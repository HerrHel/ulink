/**
 * 备份恢复审查（2026-12-26）· 导入与同步
 *
 * 内存云端复刻线上两条服务端规则（迁移 20261022000032 / 000035）：
 * 物理删除记入墓园；墓园里的 id 任何 INSERT 都静默丢弃（不报错、影响 0 行）。
 * 断言的是**现状**：用例通过 = 描述的行为存在。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useDataStore } from '../../stores/data.js'
import { useAuthStore } from '../../stores/auth.js'
import { useSyncStore } from '../../stores/sync.js'
import { clearAllSyncOps, drainSyncOps, __testStorage } from '../../stores/storage.js'
import { enqueueDirtyAsOps, pushFromQueue, __resetDeadUpserts } from '../../composables/domain/syncPush.js'
import { clearAllDeadDeletes } from '../../composables/domain/syncPending.js'
import { setSyncRemotePort, type SyncRemotePort } from '../../composables/domain/syncRemotePort.js'
import { useCloudSync, __testPendingSync, __resetInitialSync } from '../../composables/domain/useCloudSync.js'
import { importFromDataInternal } from '../../composables/domain/useDataIO.js'

vi.mock('../../lib/dbApi.js', () => {
  const q: Record<string, unknown> = {}
  for (const k of ['select', 'eq', 'order', 'limit', 'insert', 'upsert', 'update', 'delete']) q[k] = () => q
  q.maybeSingle = async () => ({ data: null, error: null })
  q.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: null, error: null }).then(ok)
  return { dbFrom: () => q, dbRpc: async () => ({ data: null, error: null }) }
})

type Row = Record<string, unknown> & { id: string; updated_at_num?: number; deleted_at?: unknown }
const TABLES = ['bookmarks', 'sibling_groups', 'categories', 'custom_attributes'] as const

function createCloud() {
  const tables = Object.fromEntries(TABLES.map(t => [t, new Map<string, Row>()])) as Record<string, Map<string, Row>>
  const graveyard = new Set<string>()
  const port: SyncRemotePort = {
    async upsert(t, r) {
      const rows = (Array.isArray(r) ? r : [r]) as Row[]
      let count = 0
      for (const x of rows) {
        if (!tables[t].has(x.id) && graveyard.has(`${t}:${x.id}`)) continue
        tables[t].set(x.id, { ...tables[t].get(x.id), ...x }); count++
      }
      return { data: null, error: null, count }
    },
    async update(t, id, _u, patch) {
      const old = tables[t].get(id)
      if (!old) return { data: null, error: null, count: 0 }
      tables[t].set(id, { ...old, ...patch })
      return { data: null, error: null, count: 1 }
    },
    async delete(t, id) { tables[t].delete(id); graveyard.add(`${t}:${id}`); return { data: null, error: null } },
    async selectSince(t, _u, since) {
      return { data: [...tables[t].values()].filter(r => (r.updated_at_num || 0) > since).map(r => ({ ...r })), error: null }
    },
    async selectSoftDeleted(t, _u, since) {
      return { data: [...tables[t].values()].filter(r => r.deleted_at && (r.updated_at_num || 0) > since), error: null }
    },
    async selectAllIds(t) { return { data: [...tables[t].keys()].map(id => ({ id })), error: null } },
    async selectGraveyardIds() {
      return { data: [...graveyard].map(k => { const [table_name, item_id] = k.split(':'); return { table_name, item_id } }), error: null }
    },
  }
  return { tables, graveyard, port }
}

const bm = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `t-${id}`, url: `https://${id}.example`, username: '', password: '', notes: '', icon: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {},
  isExpanded: false, createdAt: 1000, updatedAt: Date.now(), ...extra,
}) as any
const backup = (p: Record<string, unknown>) => ({
  categories: [], bookmarks: [], siblingGroups: [], customAttributes: [], ...p,
}) as any

let cloud: ReturnType<typeof createCloud>

beforeEach(async () => {
  setActivePinia(createPinia())
  __resetInitialSync()
  __resetDeadUpserts()
  clearAllDeadDeletes()
  __testPendingSync.clear()
  await __testStorage.clearAll()
  await clearAllSyncOps()
  cloud = createCloud()
  setSyncRemotePort(cloud.port)
  ;(useAuthStore() as any).user = { id: 'u-audit', email: 'audit@example.com' }
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  const ds = useDataStore()
  ds.categories = [
    { id: 'all', name: '全部', icon: 'grid', color: '', order: 0 },
    { id: 'uncategorized', name: '未分类', icon: 'bookmark', color: '', order: 1 },
  ] as any
  ds.bookmarks = []; ds.siblingGroups = []; ds.customAttributes = []
  ds._syncMaps()
})
afterEach(async () => {
  setSyncRemotePort(null)
  await clearAllSyncOps()
  vi.mocked(console.warn).mockRestore()
})

const push = async () => { await enqueueDirtyAsOps(); return pushFromQueue() }

describe('2. 彻底删除过的条目再从备份导入', () => {
  it('换新 ID 导入：云端收下，下次启动同步后仍在；再导一次不重复', async () => {
    const ds = useDataStore()
    const file = backup({ bookmarks: [bm('b1'), bm('other')] })
    importFromDataInternal(file, '备份')
    await push()
    useSyncStore().lastSyncAt = Date.now()

    ds.deleteBookmark('b1'); await push()
    ds.permanentDeleteBookmark('b1'); await push()
    expect(cloud.graveyard.has('bookmarks:b1')).toBe(true)

    importFromDataInternal(file, '备份')
    await push()
    expect(cloud.tables.bookmarks.has('b1r1')).toBe(true)

    __resetInitialSync() // 刷新页面
    await useCloudSync().initialSync()
    expect(ds.bookmarkMap.b1r1).toBeDefined()
    expect(ds.bookmarkMap.other).toBeDefined()

    importFromDataInternal(file, '备份')
    expect(ds.bookmarks.filter(b => b.url === 'https://b1.example')).toHaveLength(1)
  })

  it('彻底删除尚未上传时就导入：队列里的删除会不会吃掉刚导入的那条', async () => {
    const ds = useDataStore()
    const file = backup({ bookmarks: [bm('b1')] })
    importFromDataInternal(file, '备份'); await push()
    ds.deleteBookmark('b1'); await push()
    ds.permanentDeleteBookmark('b1'); await enqueueDirtyAsOps() // 离线：只入队
    importFromDataInternal(file, '备份'); await enqueueDirtyAsOps()
    await pushFromQueue()
    console.info('[先删后导] 云端', cloud.tables.bookmarks.has('b1'), '墓园', cloud.graveyard.has('bookmarks:b1'), '队列', (await drainSyncOps()).length)
    __resetInitialSync()
    useSyncStore().lastSyncAt = Date.now()
    await useCloudSync().initialSync()
    console.info('[先删后导] 重启同步后本机', !!ds.bookmarkMap.b1)
  })
})

describe('导入与另一台设备', () => {
  it('导入的新数据能完整推上云', async () => {
    const list = Array.from({ length: 1200 }, (_, i) => bm(`n${i}`, { order: i }))
    importFromDataInternal(backup({ bookmarks: list }), '备份')
    await push()
    expect(cloud.tables.bookmarks.size).toBe(1200)
  })

  it('本机同步过、另一台新建或改过同一条（本机还没拉到）：导入旧备份走应用的同步入口', async () => {
    const ds = useDataStore()
    ds.addBookmark(bm('seed')); await push()
    useSyncStore().lastSyncAt = Date.now() - 3600_000
    cloud.tables.bookmarks.set('b1', { id: 'b1', title: '另一台的新标题', url: 'https://b1.example', category_id: 'uncategorized', updated_at_num: Date.now() - 60_000, created_at_num: 1000 } as any)
    importFromDataInternal(backup({ bookmarks: [bm('b1', { title: '备份里的旧标题', updatedAt: 1000 })] }), '备份')
    await useCloudSync().syncImmediate()
    console.info('[同 id] 云端标题', cloud.tables.bookmarks.get('b1')?.title, '本机', ds.bookmarkMap.b1.title, '冲突数', useSyncStore().conflicts.length)
  })
})

describe('9. 导入时补挂子书签只标脏不记字段', () => {
  it('补挂发生时该条一定是本次新增的（整行推送对象只有新行）', async () => {
    const ds = useDataStore()
    importFromDataInternal(backup({ bookmarks: [bm('child', { parentId: 'parent' }), bm('parent')] }), '备份')
    expect(ds.bookmarkMap.child.parentId).toBe('parent')
    expect(ds._newIds.has('child')).toBe(true)
  })
})

describe('其他设备彻底删过的条目', () => {
  it('本机没有记录时问云端，引用一并换新 ID', async () => {
    const ds = useDataStore()
    const { importData } = await import('../../composables/domain/useDataIO.js')
    localStorage.setItem('lv_data_owner', 'u1')
    cloud.graveyard.add('bookmarks:b1')
    const file = backup({
      bookmarks: [bm('b1'), bm('kid', { parentId: 'b1' })],
      siblingGroups: [{
        id: 'g1', name: '组', categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false, attributes: {},
        bookmarkIds: ['b1'], notes: '<span data-bm-id="b1">卡片</span>', updatedAt: 1, useCount: 0,
      }],
    })
    importData(new File([JSON.stringify(file)], 'b.json'))
    await vi.waitFor(() => expect(ds.bookmarkMap.b1r1).toBeDefined())
    expect(ds.bookmarkMap.kid.parentId).toBe('b1r1')
    expect(ds.groupMap.g1.bookmarkIds).toEqual(['b1r1'])
    expect(ds.groupMap.g1.notes).toContain('data-bm-id="b1r1"')
  })
})
