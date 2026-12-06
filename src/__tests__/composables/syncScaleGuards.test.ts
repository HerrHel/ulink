/**
 * 万级规模同步容灾回归（2026-12-06 压测审计，见 docs/SYNC_E2E_SCALE_AUDIT.md）
 *
 * ① 整轮断网不消耗 op 重试次数（旧实现 3 轮断网即把整个队列打进死信）
 * ② 整轮断网提前止损：首块全部网络失败后不再发剩余请求
 * ③ 有成功 / 非网络错误的轮次仍按原语义计数（单条坏 op 照常进死信，不永远卡队）
 * ④ 全量对账：selectAllIds 分页跳行（他端分页期间物理删除）不会把存活项误软删并重申墓碑上云
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

type MemOp = {
  id: number
  action: 'upsert' | 'delete'
  table: 'bookmarks' | 'sibling_groups' | 'categories' | 'custom_attributes'
  itemId: string
  data: Record<string, unknown> | null
  ts: number
  retries: number
}
let _ops: MemOp[] = []
let _nextId = 1

vi.mock('../../stores/storage.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../stores/storage.js')>()
  return {
    ...actual,
    enqueueSyncOps: async (ops: Array<Omit<MemOp, 'id' | 'retries'>>) => {
      for (const op of ops) _ops.push({ ...op, data: op.data ? JSON.parse(JSON.stringify(op.data)) : null, id: _nextId++, retries: 0 })
      return true
    },
    drainSyncOps: async () => _ops.map(o => ({ ...o })),
    removeSyncOps: async (ids: number[]) => { const s = new Set(ids); _ops = _ops.filter(o => !s.has(o.id)) },
    updateSyncOpRetry: async (id: number, retries: number) => { const o = _ops.find(x => x.id === id); if (o) o.retries = retries },
    syncOpsCount: async () => _ops.length,
    clearAllSyncOps: async () => { _ops = [] },
  }
})

import { useDataStore } from '../../stores/data.js'
import { useSyncStore } from '../../stores/sync.js'
import { useAuthStore } from '../../stores/auth.js'
import { pushFromQueue, PUSH_CONCURRENCY, UPSERT_BATCH_SIZE, MAX_PUSH_RETRIES, __resetDeadUpserts } from '../../composables/domain/syncPush.js'
import { pullChanges } from '../../composables/domain/syncPull.js'
import { setSyncRemotePort, createMemorySyncPort } from '../../composables/domain/syncRemotePort.js'
import { __testPendingSync } from '../../composables/domain/useCloudSync.js'
import { toRemoteRow } from '../../composables/domain/useSyncMapping.js'
import type { SyncRemotePort } from '../../composables/domain/syncPortCore.js'
import { CAT_UNCATEGORIZED } from '../../config/constants.js'

const USER = 'user-scale'

function bm(id: string, updatedAt = 2000) {
  return {
    id, title: `t-${id}`, url: `https://${id}.example`, username: '', password: '', notes: '', icon: '',
    categoryId: CAT_UNCATEGORIZED, parentId: null, order: 0, useCount: 0, attributes: {},
    isExpanded: false, createdAt: 1000, updatedAt,
  }
}

function queueUpserts(n: number) {
  for (let i = 0; i < n; i++) {
    _ops.push({
      id: _nextId++, action: 'upsert', table: 'bookmarks', itemId: `b${i}`,
      data: { ...bm(`b${i}`), _userId: USER, _isNew: true, _changedFields: null }, ts: 1000 + i, retries: 0,
    })
  }
}

/** 包一层：前 okCalls 次放行，其后全部按浏览器断网语义抛 TypeError('Failed to fetch') */
function flakyPort(okCalls: number) {
  const inner = createMemorySyncPort()
  let calls = 0
  const gate = async <T>(f: () => Promise<T>): Promise<T> => {
    calls++
    if (calls > okCalls) throw new TypeError('Failed to fetch')
    return f()
  }
  const port: SyncRemotePort = {
    ...inner,
    upsert: (t, r) => gate(() => inner.upsert(t, r)),
    update: (t, id, u, p) => gate(() => inner.update(t, id, u, p)),
    delete: (t, id, u) => gate(() => inner.delete(t, id, u)),
  }
  return { port, calls: () => calls }
}

beforeEach(() => {
  setActivePinia(createPinia())
  __testPendingSync.clear()
  __resetDeadUpserts()
  _ops = []
  _nextId = 1
  ;(useAuthStore() as unknown as { user: unknown }).user = { id: USER, email: 's@example.com' }
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
})
afterEach(() => setSyncRemotePort(null))

describe('push：断网不消耗重试', () => {
  it('① 连续 MAX_PUSH_RETRIES+1 轮整轮断网：op 全部留队、retries 不涨、无死信', async () => {
    queueUpserts(40)
    for (let round = 0; round <= MAX_PUSH_RETRIES; round++) {
      setSyncRemotePort(flakyPort(0).port)
      expect(await pushFromQueue()).toBe(false)
    }
    expect(_ops.length).toBe(40)
    expect(_ops.every(o => o.retries === 0)).toBe(true)
    expect(JSON.parse(localStorage.getItem('lv_sync_dead_upserts') || '[]')).toEqual([])
    expect(useSyncStore().syncErrorKind).toBe('network')
  })

  it('② 整轮断网提前止损：首块全失败后不再发剩余请求', async () => {
    queueUpserts(1000) // 200 个批次任务
    const { port, calls } = flakyPort(0)
    setSyncRemotePort(port)
    await pushFromQueue()
    // 首块 PUSH_CONCURRENCY 个批次：每个批量失败后降级逐条（UPSERT_BATCH_SIZE 次）
    expect(calls()).toBeLessThanOrEqual(PUSH_CONCURRENCY * (1 + UPSERT_BATCH_SIZE))
    expect(_ops.length).toBe(1000)
  })

  it('③ 推到一半断网：成功的出队；断网当块（与成功同块）的失败计 1 次；其后整块断网即止损、不计重试', async () => {
    queueUpserts(1000) // 200 个批次任务
    const { port, calls } = flakyPort(4)
    setSyncRemotePort(port)
    await pushFromQueue()
    // 第 1 块 8 个批次：前 4 个成功（20 行出队），后 4 个失败（与成功同块 → 孤立失败，照原语义计 1 次）
    expect(_ops.length).toBe(1000 - 4 * UPSERT_BATCH_SIZE)
    expect(_ops.filter(o => o.retries === 1).length).toBe(4 * UPSERT_BATCH_SIZE)
    // 第 2 块整块网络失败 → 判定断网：该块与其后未发出的 op 一律 retries 不变
    expect(_ops.filter(o => o.retries === 0).length).toBe(1000 - 8 * UPSERT_BATCH_SIZE)
    // 止损：只发了两块（含批量失败后的逐条降级），而非对断开的网络打满 200 个批次
    expect(calls()).toBeLessThanOrEqual(2 * PUSH_CONCURRENCY * (1 + UPSERT_BATCH_SIZE))
  })

  it('③b 孤立的「伪网络错误」（同块其他请求成功）仍累计到死信，不会永远卡队', async () => {
    queueUpserts(UPSERT_BATCH_SIZE * 2) // 2 个批次，同一块
    const inner = createMemorySyncPort()
    const port: SyncRemotePort = {
      ...inner,
      // b0 所在批次（及其逐条降级里的 b0）永远报网络错误，其余正常
      upsert: async (t, r) => {
        const list = Array.isArray(r) ? r : [r]
        if (list.some(x => x.id === 'b0')) throw new TypeError('Failed to fetch')
        return inner.upsert(t, r)
      },
    }
    setSyncRemotePort(port)
    // 坏 op 独自在队时整块失败与真断网不可区分（不计重试，靠熔断器退避，每轮仅 1 个请求）；
    // 只要同轮还有别的正常编辑推送成功，它就被识别为孤立失败照常计数。这里每轮带一条新编辑。
    for (let round = 0; round < MAX_PUSH_RETRIES; round++) {
      _ops.push({
        id: _nextId++, action: 'upsert', table: 'bookmarks', itemId: `fresh${round}`,
        data: { ...bm(`fresh${round}`), _userId: USER, _isNew: true, _changedFields: null }, ts: 9000 + round, retries: 0,
      })
      await pushFromQueue()
    }
    expect(_ops.find(o => o.itemId === 'b0')).toBeUndefined()
    expect(JSON.parse(localStorage.getItem('lv_sync_dead_upserts') || '[]').map((d: { itemId: string }) => d.itemId)).toEqual(['b0'])
  })
})

describe('pull(full)：分页跳行不误删', () => {
  it('④ selectAllIds 漏返回存活行（since=0 路径有它）：本地不软删、不重申墓碑', async () => {
    const ds = useDataStore()
    ds.bookmarks = [bm('keep'), bm('other')] as never
    ds._syncMaps()
    ds._dirtyIds.clear(); ds._newIds.clear()
    useSyncStore().setLastSyncAt(5000) // canReconcile
    const rows = [bm('keep'), bm('other')].map(b => toRemoteRow('bookmark', { ...b, _userId: USER } as never, false))
    setSyncRemotePort(createMemorySyncPort({
      sinceRows: { bookmarks: rows as never },
      // 分页期间他端删了第 1 页的某行 → 'keep' 前移跨过页边界，未被 selectAllIds 返回
      allIds: { bookmarks: [{ id: 'other' }] },
    }))
    expect(await pullChanges(true)).toBe(true)
    expect(ds.bookmarkMap['keep']?.deletedAt).toBeFalsy()
    expect(_ops.filter(o => o.itemId === 'keep')).toEqual([])
  })
})
