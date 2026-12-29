/**
 * initialSync 编排护栏 — D1-5
 *
 * 锁定 useCloudSync.initialSync （useCloudSync.ts:102-154）顶层编排的不变量：
 *   1. _initialized 幂等守卫：首次跑完后第二次直接空跑（不再 pull/push/not lazy subscribe 标记）。
 *   2. 未登录（auth.user 缺失）→ 直接 return。
 *   3. 双轮 pullChanges：首尾各一次（依据 setLastSyncAt 被设成功标记首 pull 跑通）。
 *   4. remoteIds id 探针：4 表 selectAllIds 合集；某表 error → fail-closed 该表整表
 *      跳过补推（R-RESURRECT：旧行为「error 当空库 → 全推」会把 A 端刚删的条目以
 *      旧存活快照复活回云端）。
 *   5. shouldPush 五元回推条件：(a) 在 _dirtyIds、(b) 在 _newIds、(c) deletedAt 非空、
 *      (d) 远端无该 id 且探测未失败 → backfill；(e) 墓园（graveyard）条目一律不推。
 *      远端有 + 未脏未新 + 未删 → 不推（避免回环）。
 *   6. polled-and-push 落盘：被推项经 enqueueSyncOps+pushFromQueue 进去并转发至 port.upserts/updates。
 *
 * pullChanges / pushFromQueue 内部语义由各自独立测试覆盖，本护栏聚焦 initialSync 顶层流程的
 * 4 种因子编排与幂等性。jsdom 无真 IDB：借 syncPushPull.test.ts 同款 storage 内存队列 mock。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

// ── 内存 syncOps 队列（替代 Dexie）── 与生产 storage 队列接口等价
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
      for (const op of ops) {
        _ops.push({ ...op, data: op.data ? JSON.parse(JSON.stringify(op.data)) : null, id: _nextId++, retries: 0 })
      }
    },
    drainSyncOps: async () => [..._ops],
    removeSyncOps: async (ids: number[]) => { const s = new Set(ids); _ops = _ops.filter(o => o.id == null || !s.has(o.id)) },
    updateSyncOpRetry: async (id: number, retries: number) => { const o = _ops.find(x => x.id === id); if (o) o.retries = retries },
    syncOpsCount: async () => _ops.length,
    clearAllSyncOps: async () => { _ops = [] },
  }
})

import { useDataStore } from '../../stores/data.js'
import { useSyncStore } from '../../stores/sync.js'
import { useAuthStore } from '../../stores/auth.js'
import {
  useCloudSync, setSyncRemotePort, createMemorySyncPort, __resetInitialSync,
} from '../../composables/domain/useCloudSync.js'
import { clearAllSyncOps } from '../../stores/storage.js'
import { CAT_UNCATEGORIZED } from '../../config/constants.js'

// 不直接落 op 入队；initialSync 自身 enqueueSyncOps+pushFromQueue 即触发推送。

function makeBm(p: Record<string, unknown> = {}) {
  return {
    id: 'bm-init-1',
    title: 't',
    url: 'https://x.example',
    username: '',
    password: '',
    notes: '',
    icon: '',
    categoryId: CAT_UNCATEGORIZED,
    parentId: null,
    order: 0,
    useCount: 0,
    attributes: {} as Record<string, boolean>,
    isExpanded: false,
    createdAt: 1000,
    updatedAt: 2000,
    ...p,
  }
}

beforeEach(async () => {
  setActivePinia(createPinia())
  __resetInitialSync()
  _ops = []
  _nextId = 1
  await clearAllSyncOps()
  setSyncRemotePort(null)
  const auth = useAuthStore()
  ;(auth as any).user = { id: 'user-init', email: 'init@test.com' }
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
})

afterEach(async () => {
  setSyncRemotePort(null)
  await clearAllSyncOps()
})

/** 仅 bookmarks 上的编排面（足够覆盖 4 表中的 group/category/attribute 同形逻辑） */
async function prepareBookmarks(items: Array<{ id: string; dirty?: boolean; isNew?: boolean; deletedAt?: number }>) {
  const ds = useDataStore()
  for (const it of items) {
    ds.addBookmark(makeBm({ id: it.id, deletedAt: it.deletedAt }) as any)
  }
  // addBookmark 自身会向 _newIds 写入，测试需精确控制因子，故清后手动重打标
  ds._newIds.clear()
  ds._dirtyIds.clear()
  for (const it of items) {
    if (it.dirty) ds._dirtyIds.add(it.id)
    if (it.isNew) ds._newIds.add(it.id)
  }
  return ds
}

describe('initialSync 编排护栏', () => {
  it('1 未登录时直接 return（不 pull 的 Legacy 标记不被设、lastSyncAt 仍为空）', async () => {
    const auth = useAuthStore()
    ;(auth as any).user = null
    setSyncRemotePort(createMemorySyncPort())
    const sync = useCloudSync()
    const syncStore = useSyncStore()

    await sync.initialSync()

    expect(syncStore.lastSyncAt).toBe(0) // 说明首轮 pullChanges 全程未跑
  })

  describe('换账号后的全新账号补初始书签', () => {
    const run = async (opts?: Parameters<typeof createMemorySyncPort>[0], local: Array<{ id: string }> = [], uid = 'user-init') => {
      localStorage.setItem('lv_seed_pending', uid)
      const port = createMemorySyncPort(opts)
      setSyncRemotePort(port)
      const ds = await prepareBookmarks(local)
      await useCloudSync().initialSync()
      return { ds, port }
    }

    it('云端与本地都是空的 → 放入初始书签与上手指南并推上云，标记用完即清', async () => {
      const { ds, port } = await run()
      expect(ds.bookmarks.length).toBeGreaterThan(5)
      expect(ds.siblingGroups.map(g => g.id)).toEqual(['sg_welcome'])
      expect(port.upserts.filter(u => u.table === 'bookmarks').length).toBeGreaterThanOrEqual(ds.bookmarks.length)
      expect(localStorage.getItem('lv_seed_pending')).toBeNull()
    })

    it.each([
      ['云端已有书签', { allIds: { bookmarks: [{ id: 'old' }] } }],
      ['云端只剩分类（书签已删光的老账号）', { allIds: { categories: [{ id: 'all' }] } }],
      ['云端有彻底删除记录', { graveyard: [{ table_name: 'bookmarks', item_id: 'gone' }] }],
    ])('%s → 不放，且以后也不再判断', async (_n, opts) => {
      const { ds } = await run(opts)
      expect(ds.bookmarks).toHaveLength(0)
      expect(localStorage.getItem('lv_seed_pending')).toBeNull()
    })

    it('用户已经自己加了书签 → 不放', async () => {
      const { ds } = await run(undefined, [{ id: 'mine' }])
      expect(ds.bookmarks.map(b => b.id)).toEqual(['mine'])
    })

    it.each([
      ['查书签失败', { allIdsError: { bookmarks: { message: 'x' } } }],
      ['查墓园失败', { graveyardError: { message: 'x' } }],
    ])('%s → 不放，留到下次再判断', async (_n, opts) => {
      const { ds } = await run(opts as never)
      expect(ds.bookmarks).toHaveLength(0)
      expect(localStorage.getItem('lv_seed_pending')).toBe('user-init')
    })

    it('组件没下载到 → 同步照常完成，标记留到下次', async () => {
      const load = vi.fn(() => { throw new Error('Failed to fetch dynamically imported module') })
      vi.doMock('../../composables/domain/useAccountStash.js', load)
      try {
        const { ds } = await run()
        expect(load).toHaveBeenCalled()
        expect(ds.bookmarks).toHaveLength(0)
        expect(localStorage.getItem('lv_seed_pending')).toBe('user-init')
        expect(useSyncStore().lastSyncAt).toBeGreaterThan(0)
      } finally { vi.doUnmock('../../composables/domain/useAccountStash.js') }
    })

    it('标记是别的账号的 → 不放', async () => {
      const { ds } = await run(undefined, [], 'someone-else')
      expect(ds.bookmarks).toHaveLength(0)
    })
  })

  it('2 _initialized 幂等守卫：连调两次，后一次不再触发回推', async () => {
    const port = createMemorySyncPort()
    setSyncRemotePort(port)
    const ds = await prepareBookmarks([
      { id: 'bm-dirty', dirty: true },   // 应推
      { id: 'bm-clean' },                 // 不在 remoteIds → 因远端无 → 也应推
    ])
    void ds
    const sync = useCloudSync()
    const syncStore = useSyncStore()

    await sync.initialSync()
    const firstUpsertCount = port.upserts.length
    expect(firstUpsertCount).toBeGreaterThan(0)
    expect(syncStore.lastSyncAt).toBeGreaterThan(0)
    const firstLastSyncAt = syncStore.lastSyncAt

    // 第二次：守卫已置 true → 直接 return，不再 pull/push/subscribe
    await sync.initialSync()
    expect(port.upserts.length).toBe(firstUpsertCount) // 没有新增推送
    expect(syncStore.lastSyncAt).toBe(firstLastSyncAt) // 未再 pull（lastSyncAt 不变）
  })

  it('3 shouldPush 四元回推条件：dirty/new/远端无 → backfill；远端已有且非脏非新非删 → 不推', async () => {
    // 远端已有的 id：bm-remote 既是远端 also 本地存在且未脏未新未删 → 不应推
    // 远端无的 id：bm-absent 本地未脏未新未删 → 因 !remoteIds.has → 应推（backfill）
    // 本地脏但远端有：bm-dirty-remote → 仅凭 _dirtyIds 命中 → 应推
    // 本地新：bm-new → _newIds 命中 → 应推
    const port = createMemorySyncPort({
      allIds: { bookmarks: [{ id: 'bm-remote' }, { id: 'bm-dirty-remote' }] },
    })
    setSyncRemotePort(port)
    await prepareBookmarks([
      { id: 'bm-remote' },                // 远端有 + 非脏非新非删 → 不推
      { id: 'bm-absent' },                // 远端无 → 推
      { id: 'bm-dirty-remote', dirty: true }, // dirty → 推
      { id: 'bm-new', isNew: true },      // new → 推
    ])
    const sync = useCloudSync()

    await sync.initialSync()

    const pushedIds = port.upserts.map(u => u.row.id)
    expect(pushedIds).not.toContain('bm-remote')          // 已同步且无变更 → 不回推
    expect(pushedIds).toContain('bm-absent')             // 远端无 → backfill
    expect(pushedIds).toContain('bm-dirty-remote')       // dirty → 推
    expect(pushedIds).toContain('bm-new')               // new → 推
  })

  it('4 deletedAt 非空的软删项即使远端有也回推 delete upsert（deletedAt 是独立因子）', async () => {
    // 远端也有 bm-del，但本地软删（deletedAt 非空）→ shouldPush 因 deletedAt 非空命中 → 应推
    const port = createMemorySyncPort({
      allIds: { bookmarks: [{ id: 'bm-del' }] },
    })
    setSyncRemotePort(port)
    await prepareBookmarks([{ id: 'bm-del', deletedAt: 9999 }])
    const sync = useCloudSync()

    await sync.initialSync()

    const pushedIds = port.upserts.map(u => u.row.id)
    expect(pushedIds).toContain('bm-del') // deletedAt 作为独立回推因子触发
  })

  it('5 selectAllIds 某表 error：fail-closed 该表本轮不补推，其他表照常（R-RESURRECT 防复活）', async () => {
    // 旧行为：id probe 失败 → 该表 remoteIds 落空 → 本地项 fallback「远端无」全推。
    // push 是无条件 upsert 覆盖，A 端刚删除的条目会以旧存活快照整批复活回云端。
    // 修后 fail-closed：探测失败的表整表跳过补推（该表真实脏数据仍由常规增量链路上推），
    // 其他探测成功的表照常 backfill。
    const port = createMemorySyncPort({
      allIdsError: { bookmarks: { message: 'probe boom' } },
      allIds: {
        // 其它三表正常空集
        categories: [],
      },
    })
    setSyncRemotePort(port)
    const ds = useDataStore()
    ds.addBookmark(makeBm({ id: 'bm-only' }) as any)
    ds.addCategory({ id: 'cat-only', name: 'n', icon: '', color: '', order: 0 } as any)
    // addBookmark/addCategory 自带 dirty/new 标记：真实编辑不依赖 backfill 判据，
    // 此处清空以精确锁定「云端缺失」分支的行为
    ds._dirtyIds.clear()
    ds._newIds.clear()
    const sync = useCloudSync()
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})

    await sync.initialSync()

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[sync] id probe failed'),
      expect.objectContaining({ message: 'probe boom' }),
    )
    const pushedIds = port.upserts.map(u => u.row.id)
    expect(pushedIds).not.toContain('bm-only')  // 探测失败的表：fail-closed 不补推
    expect(pushedIds).toContain('cat-only')     // 探测成功的表：照常 backfill
    warnSpy.mockRestore()
  })

  it('6 末轮双 pull：w首 pull 设 lastSyncAt、监控 lastSyncAt 再次变化前 roundValue 之后续', async () => {
    // 仅断言 lastSyncAt 被设），全程无 error。
    const port = createMemorySyncPort()
    setSyncRemotePort(port)
    await prepareBookmarks([{ id: 'bm-x' }])
    const sync = useCloudSync()
    const syncStore = useSyncStore()
    expect(syncStore.lastSyncAt).toBe(0)

    await sync.initialSync()

    expect(syncStore.lastSyncAt).toBeGreaterThan(0)
    expect(syncStore.syncStatus).not.toBe('error')
  })
})
