/**
 * 「不再丢修改」回归（2026-12-25 同步审查第 1、2、4、5、6、7、8 条）
 *
 * 用真实 syncPush / syncPull / useCloudSync + 真实队列（fake-indexeddb）+ 按 updated_at_num
 * 过滤的内存云端，断言的是最终收敛结果，不是内部调用次序。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useDataStore } from '../../stores/data.js'
import { useSyncStore } from '../../stores/sync.js'
import { useAuthStore } from '../../stores/auth.js'
import { clearAllSyncOps, drainSyncOps, enqueueSyncOps } from '../../stores/storage.js'
import { persistDirty, restoreDirty } from '../../stores/dirtyPersist.js'
import { enqueueDirtyAsOps, pushFromQueue, isDeadUpsert, reenqueueDeadUpserts, __resetDeadUpserts } from '../../composables/domain/syncPush.js'
import { clearAllDeadDeletes } from '../../composables/domain/syncPending.js'
import { pullChanges } from '../../composables/domain/syncPull.js'
import { useE2E } from '../../composables/domain/useE2E.js'
import { setSyncRemotePort, type SyncRemotePort } from '../../composables/domain/syncRemotePort.js'
import { useCloudSync, __testPendingSync, __resetInitialSync } from '../../composables/domain/useCloudSync.js'
import { toRemoteRow } from '../../composables/domain/useSyncMapping.js'
import {
  canAttemptSync, getSyncCircuitSnapshot, recordSyncFailure, recordSyncSuccess, takeSyncRecovered,
} from '../../composables/domain/syncCircuit.js'

// 主密码校验值的云端读写不是本文件关注点：恒为「云端没有、写入成功」
vi.mock('../../lib/dbApi.js', () => {
  const q: Record<string, unknown> = {}
  for (const k of ['select', 'eq', 'order', 'limit', 'insert', 'upsert', 'update', 'delete']) q[k] = () => q
  q.maybeSingle = async () => ({ data: null, error: null })
  q.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok)
  return { dbFrom: () => q, dbRpc: async () => ({ data: null, error: null }) }
})

const USER = 'u-lost'
const MIN = 60_000
const HOUR = 60 * MIN
type Row = Record<string, unknown> & { id: string; updated_at_num?: number; deleted_at?: unknown }

function bm(id: string, updatedAt: number, extra: Record<string, unknown> = {}) {
  return {
    id, title: `t-${id}`, url: `https://${id}.example`, username: '', password: '', notes: '', icon: '',
    categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {},
    isExpanded: false, createdAt: 1000, updatedAt, ...extra,
  }
}

function createCloud() {
  const tables: Record<string, Map<string, Row>> = {
    bookmarks: new Map(), sibling_groups: new Map(), categories: new Map(), custom_attributes: new Map(),
  }
  const calls: string[] = []
  let failWrites = 0
  let failPulls = 0
  const writeError = () => (failWrites > 0 ? (failWrites--, { message: '500 internal' }) : null)
  const port: SyncRemotePort = {
    async upsert(t, r) {
      calls.push('write')
      const error = writeError()
      if (error) return { data: null, error }
      const rows = (Array.isArray(r) ? r : [r]) as Row[]
      for (const x of rows) tables[t].set(x.id, { ...tables[t].get(x.id), ...x })
      return { data: null, error: null, count: rows.length }
    },
    async update(t, id, _u, patch) {
      calls.push('write')
      const error = writeError()
      if (error) return { data: null, error }
      const old = tables[t].get(id)
      if (!old) return { data: null, error: null, count: 0 }
      tables[t].set(id, { ...old, ...patch })
      return { data: null, error: null, count: 1 }
    },
    async delete(t, id) {
      calls.push('write')
      const error = writeError()
      if (error) return { data: null, error }
      tables[t].delete(id)
      return { data: null, error: null }
    },
    async selectSince(t, _u, since) {
      calls.push('since')
      if (failPulls > 0) { failPulls--; return { data: null, error: { message: '500 pull' } } }
      return { data: [...tables[t].values()].filter(r => (r.updated_at_num || 0) > since).map(r => ({ ...r })), error: null }
    },
    async selectSoftDeleted(t, _u, since) {
      return { data: [...tables[t].values()].filter(r => r.deleted_at && (r.updated_at_num || 0) > since), error: null }
    },
    async selectAllIds(t) { return { data: [...tables[t].keys()].map(id => ({ id })), error: null } },
    async selectGraveyardIds() { return { data: [], error: null } },
  }
  return {
    port, calls, tables,
    failWrites: (n: number) => { failWrites = n },
    failPulls: (n: number) => { failPulls = n },
    put: (item: ReturnType<typeof bm>) => {
      tables.bookmarks.set(item.id, toRemoteRow('bookmark', { ...item, _userId: USER }, true) as unknown as Row)
    },
    title: (id = 'x') => tables.bookmarks.get(id)?.title,
    count: (kind: string) => calls.filter(c => c === kind).length,
  }
}

let cloud: ReturnType<typeof createCloud>
let sync: ReturnType<typeof useCloudSync>
let ds: ReturnType<typeof useDataStore>
const locksBefore = Object.getOwnPropertyDescriptor(navigator, 'locks')

const flush = async () => { for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(10) }
const fire = async (ev: 'online' | 'visibilitychange') => {
  ;(ev === 'online' ? window : document).dispatchEvent(new Event(ev))
  await flush()
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  // 复刻 Web Locks 的互斥串行：没有它，自动重建队列会与本轮交错，掩盖真实顺序
  let chain: Promise<unknown> = Promise.resolve()
  Object.defineProperty(navigator, 'locks', {
    configurable: true,
    value: {
      request: (_n: string, _o: unknown, fn: () => Promise<unknown>) => {
        const p = chain.then(() => fn())
        chain = p.catch(() => {})
        return p
      },
    },
  })
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await clearAllSyncOps()
  __testPendingSync.clear()
  __resetDeadUpserts()
  clearAllDeadDeletes()
  ;(useAuthStore() as unknown as { user: unknown }).user = { id: USER, email: 's@example.com' }
  cloud = createCloud()
  setSyncRemotePort(cloud.port)
  sync = useCloudSync()

  const old = Date.now() - 5 * HOUR
  cloud.put(bm('x', old))
  ds = useDataStore()
  ds.bookmarks = [bm('x', old)] as unknown as typeof ds.bookmarks
  ds._syncMaps()
  // 种子数据的初始标记不参与断言
  ds.drainDirtyIds(); ds.drainNewIds(); ds.drainDeletedIds(); ds.drainChangedFields()
  useSyncStore().setLastSyncAt(Date.now() - MIN)
})

afterEach(() => {
  sync.destroyOnlineListener()
  setSyncRemotePort(null)
  if (locksBefore) Object.defineProperty(navigator, 'locks', locksBefore)
  else delete (navigator as unknown as { locks?: unknown }).locks
  vi.useRealTimers()
  vi.restoreAllMocks()
})

const edit = async (patch: Record<string, unknown>) => { ds.updateBookmark('x', patch); await enqueueDirtyAsOps() }
/** 连续失败到移出队列 */
const pushUntilDead = async () => {
  cloud.failWrites(3)
  // 中间的拉取成功会清零失败计数，熔断不打开（真实情形：只有写入在失败）
  for (let i = 0; i < 3; i++) { await pushFromQueue(); recordSyncSuccess() }
  expect(await drainSyncOps()).toHaveLength(0)
}
const openCircuit = () => {
  for (let i = 0; i < 3; i++) recordSyncFailure('500')
  vi.setSystemTime(Date.now() + 61_000)
}

describe('第 1 条：重建同步队列不丢排队内容', () => {
  it('已入队的修改仍会上云', async () => {
    await edit({ title: '新标题' })
    expect(await sync.resyncAllToCloud()).toBe(true)
    expect(cloud.title()).toBe('新标题')
    expect(await drainSyncOps()).toHaveLength(0)
  })

  it('排队中的彻底删除仍会上云，条目不复活', async () => {
    ds.permanentDeleteBookmark('x')
    await enqueueDirtyAsOps()
    await sync.resyncAllToCloud()
    expect(cloud.tables.bookmarks.has('x')).toBe(false)
    expect(ds.bookmarkMap.x).toBeUndefined()
  })

  it('局部修改对应的行云端缺失时，补成整行上传', async () => {
    await edit({ title: '新标题' })
    cloud.tables.bookmarks.clear()
    expect(await sync.resyncAllToCloud()).toBe(true)
    expect(cloud.tables.bookmarks.get('x')).toMatchObject({ title: '新标题', url: 'https://x.example' })
  })

  it('拉取失败时如实返回失败，队列原样保留', async () => {
    await edit({ title: '新标题' })
    cloud.failPulls(1)
    expect(await sync.resyncAllToCloud()).toBe(false)
    expect(cloud.title() === '新标题' || (await drainSyncOps()).length > 0).toBe(true)
  })

  it('他端已有更新时先判冲突，不拿旧修改覆盖云端', async () => {
    await edit({ title: '我的' })
    cloud.put(bm('x', Date.now() + 1000, { title: '他端' }))
    await sync.resyncAllToCloud()
    expect(cloud.title()).toBe('他端')
    expect(useSyncStore().conflicts).toHaveLength(1)
  })

  it.each(['online', 'visibilitychange'] as const)('故障恢复轮拉成功、推失败一次（%s）：修改最终上云', async (ev) => {
    sync.initOnlineListener()
    openCircuit()
    ds.updateBookmark('x', { title: '新标题' })
    cloud.failWrites(1)
    await fire(ev)
    await vi.advanceTimersByTimeAsync(3000)
    await flush()
    expect(cloud.title()).toBe('新标题')
  })
})

describe('第 5 条：移出队列的修改会自动补推', () => {
  it('冷却后由定时同步补推，期间计入待同步数', async () => {
    sync.initOnlineListener()
    await edit({ title: '新标题' })
    await pushUntilDead()
    await vi.advanceTimersByTimeAsync(MIN)
    await flush()
    expect(cloud.title()).toBe('t-x')
    expect(useSyncStore().pendingCount).toBe(1)

    // 每分钟让当前轮完成，避免一次跳过 11 分钟把所有轮询都压进同一个慢请求。
    for (let i = 0; i < 11; i++) {
      await vi.advanceTimersByTimeAsync(MIN)
      await navigator.locks.request('linkvault-sync', { mode: 'exclusive' }, async () => {})
    }
    expect(cloud.title()).toBe('新标题')
    expect(useSyncStore().pendingCount).toBe(0)
  })

  it('手动全量同步立即补推，不等冷却', async () => {
    await edit({ title: '新标题' })
    await pushUntilDead()
    expect(await sync.fullSync()).toBe(true)
    expect(cloud.title()).toBe('新标题')
  })

  it('新建条目移出队列后，全量同步不会把它当成云端已删', async () => {
    ds.bookmarks.push(bm('fresh', Date.now()) as never)
    ds._syncMaps()
    ds._markDirty('fresh'); ds._newIds.add('fresh')
    await enqueueDirtyAsOps()
    cloud.failWrites(3)
    for (let i = 0; i < 3; i++) await pushFromQueue()
    await sync.fullSync()
    expect(cloud.tables.bookmarks.has('fresh')).toBe(true)
    expect(ds.bookmarkMap.fresh.deletedAt).toBeFalsy()
  })

  it('彻底删除再次失败后，冷却期过了还会再补推', async () => {
    sync.initOnlineListener()
    ds.permanentDeleteBookmark('x')
    await enqueueDirtyAsOps()
    cloud.failWrites(6)
    for (let i = 0; i < 3; i++) await pushFromQueue()
    await vi.advanceTimersByTimeAsync(30 * MIN)
    await flush()
    expect(cloud.tables.bookmarks.has('x')).toBe(false)
  })

  it('移出队列后又改了别的字段：两次修改都上云', async () => {
    await edit({ notes: '备注' })
    await pushUntilDead()
    vi.setSystemTime(Date.now() + 1000)
    await edit({ title: '新标题' })
    expect(await pushFromQueue()).toBe(true)
    expect(cloud.tables.bookmarks.get('x')).toMatchObject({ title: '新标题', notes: '备注' })
  })

  it('冷却期内他端有更新：报冲突而不是静默盖掉本地修改；采用云端后不再补推', async () => {
    await edit({ title: '我的' })
    await pushUntilDead()
    cloud.put(bm('x', Date.now() + 1000, { title: '他端' }))
    await pullChanges(false)
    expect(ds.bookmarkMap.x.title).toBe('我的')
    expect(useSyncStore().conflicts).toHaveLength(1)

    sync.resolveConflict('x', false, 'bookmark')
    expect(ds.bookmarkMap.x.title).toBe('他端')
    expect(isDeadUpsert('bookmarks', 'x', Number.MAX_SAFE_INTEGER)).toBe(false)
  })
})

describe('第 6 条：上传失败后停在页面上会自动重试', () => {
  it('下一次定时同步就补推', async () => {
    sync.initOnlineListener()
    await edit({ title: '新标题' })
    cloud.failWrites(1)
    await pushFromQueue()
    await vi.advanceTimersByTimeAsync(MIN)
    await flush()
    expect(cloud.title()).toBe('新标题')
  })

  it('关闭自动同步时定时器只拉不推', async () => {
    sync.initOnlineListener()
    useSyncStore().setAutoSync(false)
    await edit({ title: '新标题' })
    await vi.advanceTimersByTimeAsync(2 * MIN)
    await flush()
    expect(cloud.count('since')).toBeGreaterThan(0)
    expect(cloud.count('write')).toBe(0)
  })
})

describe('第 7 条：拉取失败不报成功', () => {
  it.each([false, true])('fullSync 返回 false 并保留错误（有待推送：%s）', async (hasEdit) => {
    if (hasEdit) ds.updateBookmark('x', { title: '新标题' })
    cloud.failPulls(1)
    expect(await sync.fullSync()).toBe(false)
    expect(useSyncStore().syncStatus).toBe('error')
    expect(useSyncStore().syncError).toContain('500 pull')
    if (hasEdit) {
      // 不知道他端有没有改过就不推（推了会静默盖掉）；修改留在队列，拉取成功后上云
      expect(cloud.title()).toBe('t-x')
      expect(await sync.fullSync()).toBe(true)
      expect(cloud.title()).toBe('新标题')
    }
  })
})

describe('第 8 条：故障暂停与恢复', () => {
  it('暂停期间定时同步不发请求，到期只放行探活', async () => {
    sync.initOnlineListener()
    cloud.failPulls(Number.MAX_SAFE_INTEGER)
    for (let i = 0; i < 3; i++) recordSyncFailure('500')
    await vi.advanceTimersByTimeAsync(10 * MIN)
    await flush()
    // 四张表一轮；退避 1、2、5 分钟，10 分钟内最多 3 次探活
    expect(cloud.count('since') / 4).toBeLessThanOrEqual(3)
    expect(cloud.count('since')).toBeGreaterThan(0)
    expect(getSyncCircuitSnapshot().state).toBe('open')
  })

  it('同一轮先拉后推都成功，恢复标志仍在', () => {
    for (let i = 0; i < 3; i++) recordSyncFailure('500')
    expect(canAttemptSync(Date.now() + 61_000)).toBe(true)
    recordSyncSuccess()
    recordSyncSuccess()
    expect(takeSyncRecovered()).toBe(true)
    expect(takeSyncRecovered()).toBe(false)
  })

  it('切回前台只拉一轮', async () => {
    sync.initOnlineListener()
    cloud.calls.length = 0
    await fire('visibilitychange')
    expect(cloud.count('since')).toBe(4)
  })
})

describe('第 2 条：刷新页面后仍能认出冲突', () => {
  /** fake-indexeddb 走真实 setImmediate，不受假时钟控制 */
  const settle = async () => {
    for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r))
    await flush()
  }
  /** 刷新 = 内存状态全部重建；只有书签数据、待同步标记、IDB 队列与 localStorage 留下 */
  const reload = async () => {
    // 旧页面的收尾动作必须先跑完：Pinia 的 action 会把 active 实例切回旧的那份
    await settle()
    sync.destroyOnlineListener()
    persistDirty(ds)
    const saved = JSON.parse(JSON.stringify(ds.bookmarks))
    __testPendingSync.clear()
    __resetInitialSync()
    setActivePinia(createPinia())
    ;(useAuthStore() as unknown as { user: unknown }).user = { id: USER, email: 's@example.com' }
    ds = useDataStore()
    ds.bookmarks = saved
    ds._syncMaps()
    restoreDirty(ds)
    sync = useCloudSync()
    expect(useSyncStore().lastSyncAt).toBe(0)
  }
  const start = async () => {
    const p = sync.initialSync()
    for (let i = 0; i < 5; i++) { await settle(); await vi.advanceTimersByTimeAsync(500) }
    await p
  }
  const remoteEdit = (title = '他端') => cloud.put(bm('x', Date.now() + 1000, { title }))
  const expectConflict = () => {
    expect(ds.bookmarkMap.x.title).toBe('我的')
    expect(cloud.title()).toBe('他端')
    expect(useSyncStore().conflicts.map(c => c.id)).toEqual(['x'])
  }

  beforeEach(async () => { expect(await pullChanges(false)).toBe(true) })

  it('修改已入队：两边都不被覆盖', async () => {
    await edit({ title: '我的' })
    remoteEdit()
    await reload()
    await start()
    expectConflict()
  })

  it('修改尚未入队：两边都不被覆盖', async () => {
    ds.updateBookmark('x', { title: '我的' })
    remoteEdit()
    await reload()
    await start()
    expectConflict()
  })

  it('修改已移出队列等待补推：两边都不被覆盖', async () => {
    await edit({ title: '我的' })
    await pushUntilDead()
    remoteEdit()
    await reload()
    await start()
    expectConflict()
  })

  it('冲突没处理就刷新：横幅重新出现，之后保留本地能上云', async () => {
    await edit({ title: '我的' })
    remoteEdit()
    await pullChanges(false)
    expectConflict()
    await vi.advanceTimersByTimeAsync(HOUR)
    await reload()
    await start()
    expectConflict()

    sync.resolveConflict('x', true, 'bookmark')
    await settle()
    await vi.advanceTimersByTimeAsync(5000)
    await settle()
    expect(cloud.title()).toBe('我的')
    expect(useSyncStore().conflicts).toHaveLength(0)
  })

  it('刷新后首次拉取失败：不抢先上传，拉取恢复后报冲突', async () => {
    await edit({ title: '我的' })
    remoteEdit()
    await reload()
    cloud.failPulls(4)
    await start()
    expect(cloud.title()).toBe('他端')
    await vi.advanceTimersByTimeAsync(2 * MIN)
    await settle()
    expectConflict()
  })

  it('刷新后首次拉取失败、他端没改：恢复后照常上云', async () => {
    await edit({ title: '我的' })
    await reload()
    cloud.failPulls(4)
    await start()
    await vi.advanceTimersByTimeAsync(2 * MIN)
    await settle()
    expect(cloud.title()).toBe('我的')
    expect(useSyncStore().conflicts).toHaveLength(0)
  })

  it('他端没改时不误报，修改照常上云', async () => {
    await edit({ title: '我的' })
    await reload()
    await start()
    expect(cloud.title()).toBe('我的')
    expect(useSyncStore().conflicts).toHaveLength(0)
    expect(await drainSyncOps()).toHaveLength(0)
  })

  it('补推已写进云端、出队前就刷新：不把自己的写入当成冲突', async () => {
    await edit({ title: '我的' })
    await pushUntilDead()
    vi.setSystemTime(Date.now() + MIN)
    await reenqueueDeadUpserts(true)
    const [op] = await drainSyncOps()
    cloud.put(op.data as unknown as ReturnType<typeof bm>)
    await reload()
    await start()
    expect(useSyncStore().conflicts).toHaveLength(0)
    expect(cloud.title()).toBe('我的')
    expect(await drainSyncOps()).toHaveLength(0)
  })

  it.each([true, false])('彻底删除后刷新，条目不复活（已入队：%s）', async (queued) => {
    ds.permanentDeleteBookmark('x')
    if (queued) await enqueueDirtyAsOps()
    await reload()
    await start()
    await vi.advanceTimersByTimeAsync(2 * MIN)
    await settle()
    expect(cloud.tables.bookmarks.has('x')).toBe(false)
    expect(ds.bookmarkMap.x).toBeUndefined()
  })

  it('从未同步过的账号首次登录：不弹冲突（沿用按本地上传）', async () => {
    localStorage.removeItem('lv_sync_baseline')
    ds.updateBookmark('x', { title: '我的' })
    remoteEdit()
    await reload()
    await start()
    expect(useSyncStore().conflicts).toHaveLength(0)
  })
})

describe('设置 / 修改主密码不丢排队中的删除', () => {
  const PW = 'old-master-pw'
  const change = {
    首次设置主密码: (e2e: ReturnType<typeof useE2E>) => e2e.setupMasterPassword(PW),
    修改主密码: (e2e: ReturnType<typeof useE2E>) => e2e.changeMasterPassword('', 'new-master-pw'),
  }
  type Name = keyof typeof change
  const prepare = async (name: Name) => {
    const e2e = useE2E()
    if (name === '修改主密码') await e2e.setupMasterPassword(PW)
    cloud.put(bm('keep', Date.now() - 5 * HOUR))
    ds.bookmarks.push(bm('keep', Date.now() - 5 * HOUR) as never)
    ds._syncMaps()
    return e2e
  }
  const queueDelete = async () => { ds.permanentDeleteBookmark('x'); await enqueueDirtyAsOps() }

  it.each(Object.keys(change) as Name[])('%s：排队的彻底删除随本次上云', async (name) => {
    const e2e = await prepare(name)
    await queueDelete()
    expect(await change[name](e2e)).toBe(true)
    expect(cloud.tables.bookmarks.has('x')).toBe(false)
    expect(cloud.tables.bookmarks.has('keep')).toBe(true)
    expect(await drainSyncOps()).toHaveLength(0)
  }, 30000)

  it.each(Object.keys(change) as Name[])('%s时上传失败：删除仍在队列，之后补上且不复活', async (name) => {
    const e2e = await prepare(name)
    await queueDelete()
    cloud.failWrites(1000)
    await change[name](e2e)
    expect((await drainSyncOps()).filter(o => o.action === 'delete').map(o => o.itemId)).toEqual(['x'])

    cloud.failWrites(0)
    await sync.fullSync()
    expect(cloud.tables.bookmarks.has('x')).toBe(false)
    expect(ds.bookmarkMap.x).toBeUndefined()
  }, 30000)

  it('重复条目的云端清理（本地没有这一条）同样保留', async () => {
    const e2e = await prepare('修改主密码')
    cloud.put(bm('dup', Date.now() - HOUR))
    await enqueueSyncOps([{
      action: 'upsert', table: 'bookmarks', itemId: 'dup', ts: Date.now(),
      data: { ...bm('dup', Date.now()), deletedAt: Date.now(), _userId: USER },
    }])
    await change.修改主密码(e2e)
    expect(cloud.tables.bookmarks.get('dup')?.deleted_at).toBeTruthy()
  }, 30000)

  it('排队的旧修改不重复留在队列，云端拿到的是最新内容', async () => {
    const e2e = await prepare('修改主密码')
    await edit({ title: '新标题' })
    await change.修改主密码(e2e)
    expect(cloud.title()).toBe('新标题')
    expect(await drainSyncOps()).toHaveLength(0)
  }, 30000)

  it('删除后又恢复了同一条：以恢复为准', async () => {
    const e2e = await prepare('修改主密码')
    const back = { ...ds.bookmarkMap.x }
    await queueDelete()
    ds.bookmarks.push(back)
    ds._syncMaps()
    ds._markDirty('x'); ds._newIds.add('x')
    await change.修改主密码(e2e)
    expect(cloud.tables.bookmarks.has('x')).toBe(true)
    expect(await drainSyncOps()).toHaveLength(0)
  }, 30000)
})

describe('第 4 条：把成员移出组', () => {
  const settle = async () => {
    for (let i = 0; i < 40; i++) await new Promise(r => setImmediate(r))
    await flush()
  }
  const grp = (bookmarkIds: string[], updatedAt: number, notes = '') => ({
    id: 'g', name: '组', categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false,
    attributes: { isGroup: true }, bookmarkIds, notes, useCount: 0, isPublic: false, updatedAt,
  })
  /** 他端写入云端（不影响本机） */
  const remoteSet = (ids: string[], at = Date.now(), notes = '') => {
    cloud.tables.sibling_groups.set('g', toRemoteRow('group', { ...grp(ids, at, notes), _userId: USER }, true) as unknown as Row)
  }
  const remoteIds = () => cloud.tables.sibling_groups.get('g')?.bookmark_ids
  const localIds = () => ds.groupMap.g.bookmarkIds
  const setIds = (bookmarkIds: string[]) => ds.updateGroup('g', { bookmarkIds })
  /** 编辑后等防抖推送跑完（不经过定时拉取） */
  const autoPush = async () => {
    void sync.debouncedSync()
    await settle()
    await vi.advanceTimersByTimeAsync(3100)
    await settle()
  }

  beforeEach(async () => {
    const old = Date.now() - 5 * HOUR
    for (const id of ['a', 'b', 'n', 'm']) {
      cloud.put(bm(id, old))
      ds.bookmarks.push(bm(id, old) as never)
    }
    remoteSet(['a', 'b', 'm'], old)
    ds.siblingGroups = [grp(['a', 'b', 'm'], old)] as unknown as typeof ds.siblingGroups
    ds._syncMaps()
    ds.drainDirtyIds(); ds.drainNewIds(); ds.drainChangedFields()
    expect(await pullChanges(false)).toBe(true)
    await vi.advanceTimersByTimeAsync(1000)
  })

  it.each([false, true])('他端移出后，本机同步到（全量同步：%s）', async (full) => {
    remoteSet(['a', 'b'])
    await pullChanges(full)
    expect(localIds()).toEqual(['a', 'b'])
  })

  it('他端移出后本机改笔记，成员不会被带回去', async () => {
    remoteSet(['a', 'b'])
    await vi.advanceTimersByTimeAsync(1000)
    // 编辑器每次保存都会带上一份成员数组（内容没变）
    ds.updateGroup('g', { notes: '<p>新笔记</p>', bookmarkIds: ['a', 'b', 'm'] })
    await autoPush()
    expect(cloud.tables.sibling_groups.get('g')?.notes).toBe('<p>新笔记</p>')
    expect(remoteIds()).toEqual(['a', 'b'])
    expect(localIds()).toEqual(['a', 'b'])
  })

  it('他端移出、本机随后加别的：两边的改动都生效', async () => {
    remoteSet(['a', 'b'])
    await vi.advanceTimersByTimeAsync(1000)
    setIds(['a', 'b', 'm', 'n'])
    await autoPush()
    expect(remoteIds()).toEqual(['a', 'b', 'n'])
    expect(localIds()).toEqual(['a', 'b', 'n'])
  })

  it('他端新加、本机随后移出别的：两边的改动都生效', async () => {
    remoteSet(['a', 'b', 'm', 'n'])
    await vi.advanceTimersByTimeAsync(1000)
    setIds(['a', 'b'])
    await autoPush()
    expect(remoteIds()).toEqual(['a', 'b', 'n'])
    expect(localIds()).toEqual(['a', 'b', 'n'])
  })

  it('离线期间的改动：恢复后先拉再推，同样合并', async () => {
    sync.initOnlineListener()
    remoteSet(['a', 'b'])
    await vi.advanceTimersByTimeAsync(1000)
    setIds(['a', 'b', 'm', 'n'])
    await enqueueDirtyAsOps()
    await fire('online')
    await settle()
    expect(remoteIds()).toEqual(['a', 'b', 'n'])
    expect(localIds()).toEqual(['a', 'b', 'n'])
  })

  it('连续两次改动之间他端移出：仍按最近一次上云的名单合并', async () => {
    setIds(['a', 'b', 'm', 'n'])
    await autoPush()
    expect(remoteIds()).toEqual(['a', 'b', 'm', 'n'])
    remoteSet(['a', 'b', 'm'], Date.now())
    await vi.advanceTimersByTimeAsync(1000)
    setIds(['b', 'm', 'n'])
    await autoPush()
    expect(remoteIds()).toEqual(['b', 'm'])
    expect(localIds()).toEqual(['b', 'm'])
  })

  it('他端没动时，本机移出与重排原样上云', async () => {
    setIds(['m', 'a'])
    await autoPush()
    expect(remoteIds()).toEqual(['m', 'a'])
    expect(localIds()).toEqual(['m', 'a'])
  })

  it('本机移出后又撤销：成员还在', async () => {
    setIds(['a', 'b'])
    setIds(['a', 'b', 'm'])
    await autoPush()
    await pullChanges(false)
    expect(remoteIds()).toEqual(['a', 'b', 'm'])
    expect(localIds()).toEqual(['a', 'b', 'm'])
  })

  it('推送前的成员核对失败：不拿旧名单硬推，下一轮定时同步补上', async () => {
    sync.initOnlineListener()
    remoteSet(['a', 'b'])
    await vi.advanceTimersByTimeAsync(1000)
    setIds(['a', 'b', 'm', 'n'])
    cloud.failPulls(5)
    await autoPush()
    expect(remoteIds()).toEqual(['a', 'b'])
    await vi.advanceTimersByTimeAsync(2 * MIN)
    await settle()
    expect(remoteIds()).toEqual(['a', 'b', 'n'])
  })

  it('升级前就排队、没记下原名单的改动：保持本机名单，不丢新加的', async () => {
    setIds(['a', 'b', 'm', 'n'])
    await enqueueDirtyAsOps()
    localStorage.removeItem('lv_sync_group_base')
    await pullChanges(false)
    await pullChanges(true)
    expect(localIds()).toContain('n')
    await pushFromQueue()
    expect(remoteIds()).toContain('n')
  })

  it('首轮同步按时间取云端版本时，本机未上云的新成员不丢', async () => {
    setIds(['a', 'b', 'm', 'n'])
    // 推送失败被移出队列：不再是待推状态
    ds.drainDirtyIds(); ds.drainNewIds(); ds.drainChangedFields()
    localStorage.removeItem('lv_sync_baseline')
    useSyncStore().setLastSyncAt(0)
    await vi.advanceTimersByTimeAsync(1000)
    remoteSet(['a', 'b'])
    await pullChanges(true)
    expect(localIds()).toEqual(['a', 'b', 'n'])
    await autoPush()
    expect(remoteIds()).toEqual(['a', 'b', 'n'])
  })

  describe('笔记里的书签卡片跟着名单走', () => {
    const card = (id: string) => `<span class="group-inline-card" data-bm-id="${id}">t-${id}</span>`
    const cardsIn = (html: unknown) => [...String(html ?? '').matchAll(/data-bm-id="([^"]+)"/g)].map(m => m[1])
    const remoteCards = () => cardsIn(cloud.tables.sibling_groups.get('g')?.notes)

    beforeEach(async () => {
      remoteSet(['a', 'b', 'm'], Date.now(), `<p>${card('a')}${card('b')}${card('m')}</p>`)
      await pullChanges(false)
      expect(cardsIn(ds.groupMap.g.notes)).toEqual(['a', 'b', 'm'])
      await vi.advanceTimersByTimeAsync(1000)
    })

    it.each(['即时推送', '定时同步'])('他端移出后本机没刷新就改笔记：卡片不会被带回去（%s）', async (via) => {
      remoteSet(['a', 'b'], Date.now(), `<p>${card('a')}${card('b')}</p>`)
      await vi.advanceTimersByTimeAsync(1000)
      ds.updateGroup('g', { notes: `<p>${card('a')}${card('b')}${card('m')}</p><p>新写的</p>`, bookmarkIds: ['a', 'b', 'm'] })
      if (via === '即时推送') await autoPush()
      else { await enqueueDirtyAsOps(); await pullChanges(false); await pushFromQueue() }
      expect(remoteCards()).toEqual(['a', 'b'])
      expect(cloud.tables.sibling_groups.get('g')?.notes).toContain('新写的')
      expect(remoteIds()).toEqual(['a', 'b'])
      expect(cardsIn(ds.groupMap.g.notes)).toEqual(['a', 'b'])
    })

    it('他端加入后本机没刷新就改笔记：新加的卡片不会被抹掉', async () => {
      remoteSet(['a', 'b', 'm', 'n'], Date.now(), `<p>${card('a')}${card('b')}${card('m')}${card('n')}</p>`)
      await vi.advanceTimersByTimeAsync(1000)
      ds.updateGroup('g', { notes: `<p>${card('a')}${card('b')}${card('m')}</p><p>新写的</p>` })
      await autoPush()
      expect(remoteCards().sort()).toEqual(['a', 'b', 'm', 'n'])
      expect(remoteIds()).toEqual(['a', 'b', 'm', 'n'])
      expect(cardsIn(ds.groupMap.g.notes).sort()).toEqual(['a', 'b', 'm', 'n'])
    })

    it('本机只改了名单：采用他端刚改的笔记', async () => {
      remoteSet(['a', 'b'], Date.now(), `<p>${card('a')}${card('b')}他端写的</p>`)
      await vi.advanceTimersByTimeAsync(1000)
      setIds(['a', 'b', 'm', 'n'])
      await autoPush()
      expect(cloud.tables.sibling_groups.get('g')?.notes).toContain('他端写的')
      expect(ds.groupMap.g.notes).toContain('他端写的')
      expect(remoteCards()).toEqual(['a', 'b'])
      expect(remoteIds()).toEqual(['a', 'b', 'n'])
    })

    it('卡片还在但名单里已没有（旧版留下的占位）：能移除', async () => {
      const { removeBmFromGroup } = await import('../../composables/domain/useGroup.js')
      ds.groupMap.g.bookmarkIds = ['a', 'b']
      removeBmFromGroup('m', 'g')
      expect(cardsIn(ds.groupMap.g.notes)).toEqual(['a', 'b'])
      expect(localIds()).toEqual(['a', 'b'])
    })

    it('编辑器没打开时移出：笔记里的卡片一并去掉', async () => {
      const { removeFromSrcGroup } = await import('../../composables/domain/useGroup.js')
      expect(removeFromSrcGroup('g', 'm')).toBe(true)
      await autoPush()
      expect(remoteCards()).toEqual(['a', 'b'])
      expect(remoteIds()).toEqual(['a', 'b'])
    })
  })

  it('只改书签时只核对书签一张表', async () => {
    cloud.calls.length = 0
    ds.updateBookmark('x', { title: '新标题' })
    await autoPush()
    expect(cloud.title()).toBe('新标题')
    expect(cloud.count('since')).toBe(1)
  })
})
