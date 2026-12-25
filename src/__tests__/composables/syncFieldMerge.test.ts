/**
 * 两端各改各的（2026-12-25 同步审查第二轮六类问题）
 *
 * 内存云端按「写入时刻」盖服务器时间（updated_at），与行里设备自报的 updated_at_num 分开，
 * 才能复现设备时钟不准、离线后晚上传等情形。断言的是两端最终内容。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useDataStore } from '../../stores/data.js'
import { useSyncStore } from '../../stores/sync.js'
import { useAuthStore } from '../../stores/auth.js'
import { clearAllSyncOps, drainSyncOps } from '../../stores/storage.js'
import { enqueueDirtyAsOps, pushFromQueue, __resetDeadUpserts } from '../../composables/domain/syncPush.js'
import { clearAllDeadDeletes, markSyncBaseline } from '../../composables/domain/syncPending.js'
import { persistDirty, restoreDirty } from '../../stores/dirtyPersist.js'
import { pullChanges } from '../../composables/domain/syncPull.js'
import { setSyncRemotePort, type SyncRemotePort } from '../../composables/domain/syncRemotePort.js'
import { useCloudSync, __testPendingSync, __resetInitialSync } from '../../composables/domain/useCloudSync.js'
import { resolveConflict } from '../../composables/domain/useSyncConflict.js'
import { toRemoteRow } from '../../composables/domain/useSyncMapping.js'
import { __resetSyncCircuit } from '../../composables/domain/syncCircuit.js'
import { clearGroupBases } from '../../lib/groupMembers.js'

const USER = 'u-merge'
const MIN = 60_000
const HOUR = 60 * MIN
type Row = Record<string, unknown> & { id: string }

const tables: Record<string, Map<string, Row>> = {}
let failPulls = 0
let selects: string[] = []
const stamp = () => new Date(Date.now()).toISOString()
const write = (t: string, id: string, patch: Record<string, unknown>) =>
  tables[t].set(id, { ...tables[t].get(id), ...patch, id, updated_at: stamp() })

const port: SyncRemotePort = {
  async upsert(t, r) {
    const rows = (Array.isArray(r) ? r : [r]) as Row[]
    for (const x of rows) write(t, x.id, x)
    return { data: null, error: null, count: rows.length }
  },
  async update(t, id, _u, patch) {
    if (!tables[t].has(id)) return { data: null, error: null, count: 0 }
    write(t, id, patch)
    return { data: null, error: null, count: 1 }
  },
  async delete(t, id) { tables[t].delete(id); return { data: null, error: null } },
  async selectSince(t, _u, since) {
    selects.push(t)
    if (failPulls > 0) { failPulls--; return { data: null, error: { message: '500 pull' } } }
    return { data: [...tables[t].values()].filter(r => Date.parse(String(r.updated_at)) > since).map(r => ({ ...r })), error: null }
  },
  async selectSoftDeleted(t, _u, since) {
    return { data: [...tables[t].values()].filter(r => r.deleted_at && Date.parse(String(r.updated_at)) > since) as never, error: null }
  },
  async selectAllIds(t) { return { data: [...tables[t].keys()].map(id => ({ id })), error: null } },
  async selectGraveyardIds() { return { data: [], error: null } },
}

let ds: ReturnType<typeof useDataStore>
let sync: ReturnType<typeof useCloudSync>
const conflicts = () => useSyncStore().conflicts
const row = (t: 'bookmarks' | 'sibling_groups', id: string) => tables[t].get(id)!
const tick = (ms: number) => vi.setSystemTime(Date.now() + ms)
const flush = async () => { for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(10) }
/** 他端改动：直接写云端；at 是他端设备自报的时间 */
const other = (id: string, patch: Record<string, unknown>, at = Date.now(), t: 'bookmarks' | 'sibling_groups' = 'bookmarks') =>
  write(t, id, { ...patch, updated_at_num: at })
const push = async () => { const p = sync.syncImmediate(); await flush(); return p }
/** 定时同步的一轮：先拉后推 */
const poll = async () => {
  await enqueueDirtyAsOps()
  if (await pullChanges()) await pushFromQueue()
}
const card = (id: string) => `<span class="group-inline-card" contenteditable="false" data-bm-id="${id}">${id}</span>`

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  localStorage.clear()
  await clearAllSyncOps()
  __testPendingSync.clear(); __resetDeadUpserts(); clearAllDeadDeletes(); __resetSyncCircuit(); __resetInitialSync(); clearGroupBases()
  failPulls = 0
  for (const t of ['bookmarks', 'sibling_groups', 'categories', 'custom_attributes']) tables[t] = new Map()
  ;(useAuthStore() as unknown as { user: unknown }).user = { id: USER, email: 's@example.com' }
  setSyncRemotePort(port)
  sync = useCloudSync()
  ds = useDataStore()

  const old = Date.now() - 5 * HOUR
  const bms = ['x', 'y'].map(id => ({
    id, title: `t-${id}`, url: `https://${id}.example`, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized',
    parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1000, updatedAt: old,
  }))
  const g = {
    id: 'g', name: '组', categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false, attributes: { 'is-group': true },
    bookmarkIds: ['x'], notes: `<p>旧 ${card('x')}</p>`, useCount: 0, updatedAt: old,
  }
  for (const b of bms) write('bookmarks', b.id, toRemoteRow('bookmark', { ...b, _userId: USER }, true) as never)
  write('sibling_groups', 'g', toRemoteRow('group', { ...g, _userId: USER }, true) as never)
  ds.bookmarks = bms as never
  ds.siblingGroups = [g] as never
  ds.categories = []; ds.customAttributes = []
  ds._syncMaps()
  ds.drainDirtyIds(); ds.drainNewIds(); ds.drainDeletedIds(); ds.drainChangedFields()
  tick(5 * MIN)
  expect(await pullChanges()).toBe(true)
  tick(5 * MIN)
  selects = []
})

afterEach(() => {
  sync.destroyOnlineListener()
  setSyncRemotePort(null)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('第 1 类：拉取失败时不推送', () => {
  it.each(['online', 'visibilitychange', 'fullSync'] as const)('%s：他端的新标题不被旧修改盖掉，恢复后转冲突', async (how) => {
    sync.initOnlineListener()
    ds.updateBookmark('x', { title: '我的' })
    tick(MIN)
    other('x', { title: '他端' })
    failPulls = 4
    if (how === 'fullSync') {
      const p = sync.fullSync(); await flush()
      expect(await p).toBe(false)
      expect(useSyncStore().syncStatus).toBe('error')
    } else {
      ;(how === 'online' ? window : document).dispatchEvent(new Event(how))
      await flush()
    }
    expect(row('bookmarks', 'x').title).toBe('他端')
    expect((await drainSyncOps()).length + ds._dirtyIds.size).toBeGreaterThan(0)
    failPulls = 0
    await poll()
    expect(row('bookmarks', 'x').title).toBe('他端')
    expect(conflicts()).toHaveLength(1)
  })
})

describe('第 2 类：改的不是同一项，各取所需', () => {
  it.each(['push', 'poll'] as const)('他端改标题、本机改备注（%s）', async (how) => {
    other('x', { title: '他端标题' })
    tick(1000)
    ds.updateBookmark('x', { notes: '本机备注' })
    await (how === 'push' ? push() : poll())
    expect(row('bookmarks', 'x')).toMatchObject({ title: '他端标题', notes: '本机备注' })
    expect(ds.bookmarkMap.x).toMatchObject({ title: '他端标题', notes: '本机备注' })
    expect(conflicts()).toHaveLength(0)
  })

  it('他端修改时间更晚也不误报冲突', async () => {
    ds.updateBookmark('x', { notes: '本机备注' })
    tick(MIN)
    other('x', { title: '他端标题' })
    await poll()
    expect(ds.bookmarkMap.x).toMatchObject({ title: '他端标题', notes: '本机备注' })
    expect(row('bookmarks', 'x').notes).toBe('本机备注')
    expect(conflicts()).toHaveLength(0)
  })

  it('核对之后、写入之前他端才改：下一轮拉取补齐', async () => {
    ds.updateBookmark('x', { notes: '本机备注' })
    await enqueueDirtyAsOps()
    other('x', { title: '他端标题' }, Date.now() - 1000)
    await pushFromQueue()
    await pullChanges()
    expect(ds.bookmarkMap.x).toMatchObject({ title: '他端标题', notes: '本机备注' })
  })

  it('他端时钟慢 10 分钟：之后的修改仍能收到', async () => {
    ds.updateBookmark('x', { title: '一' }); await push(); await pullChanges()
    tick(MIN)
    other('x', { title: '二' }, Date.now() - 10 * MIN)
    await pullChanges()
    expect(ds.bookmarkMap.x.title).toBe('二')
  })

  it('他端时钟慢，本机关着页面时写入：重新打开后也能收到', async () => {
    ds.updateBookmark('x', { title: '一' }); await push(); await pullChanges()
    tick(10 * MIN)
    other('x', { title: '二' }, Date.now() - 30 * MIN)
    const s = useSyncStore()
    markSyncBaseline(USER)
    s.resetSyncState() // 刷新后内存进度归零
    await pullChanges()
    expect(ds.bookmarkMap.x.title).toBe('二')
  })

  it('他端取消置顶、清空备注也会合并过来', async () => {
    ds.updateBookmark('x', { notes: '备注' }); ds.togglePin('bookmark', 'x'); await push(); await pullChanges()
    tick(MIN)
    other('x', { notes: '', pinned_at: null })
    ds.updateBookmark('x', { title: '新' })
    await push()
    expect(ds.bookmarkMap.x.notes).toBe('')
    expect(ds.bookmarkMap.x.pinnedAt ?? null).toBeNull()
    expect(row('bookmarks', 'x')).toMatchObject({ title: '新', pinned_at: null })
  })

  it('本机的使用次数不会被云端旧值冲回', async () => {
    ds.bookmarkMap.x.useCount = 7
    await pullChanges(); await pullChanges(true)
    expect(ds.bookmarkMap.x.useCount).toBe(7)
  })

  it('没有任何改动时重复拉取不改写本地', async () => {
    const before = JSON.stringify([ds.bookmarks, ds.siblingGroups])
    await pullChanges(); await pullChanges(true)
    expect(JSON.stringify([ds.bookmarks, ds.siblingGroups])).toBe(before)
    expect(ds._dirtyIds.size).toBe(0)
  })
})

describe('第 3 类：删除组里的书签不影响组的其他内容', () => {
  it.each(['push', 'poll'] as const)('他端刚改了组名和笔记（%s）', async (how) => {
    other('g', { name: '新名', notes: `<p>新笔记 ${card('x')}</p>` }, Date.now(), 'sibling_groups')
    tick(1000)
    ds.deleteBookmark('x')
    await (how === 'push' ? push() : poll())
    expect(row('sibling_groups', 'g')).toMatchObject({ name: '新名', bookmark_ids: [] })
    expect(row('sibling_groups', 'g').notes).toContain('新笔记')
    expect(ds.groupMap.g.name).toBe('新名')
    expect(conflicts()).toHaveLength(0)
  })
})

describe('第 4 类：他端删除又恢复，组成员跟着回来', () => {
  it.each([0, -5 * MIN])('他端时钟偏差 %d 毫秒', async (skew) => {
    other('x', { deleted_at: stamp() }, Date.now() + skew)
    other('g', { bookmark_ids: [] }, Number(row('sibling_groups', 'g').updated_at_num), 'sibling_groups')
    await poll()
    expect(ds.bookmarkMap.x.deletedAt).toBeTruthy()
    expect(ds.groupMap.g.bookmarkIds).toEqual([])
    tick(MIN)
    other('x', { deleted_at: null }, Date.now() + skew)
    other('g', { bookmark_ids: ['x'] }, Number(row('sibling_groups', 'g').updated_at_num), 'sibling_groups')
    await poll(); await poll()
    expect(ds.bookmarkMap.x.deletedAt).toBeFalsy()
    expect(ds.groupMap.g.bookmarkIds).toEqual(['x'])
    expect(row('sibling_groups', 'g').bookmark_ids).toEqual(['x'])
  })

  it('恢复之后再编辑这个组，成员不会又被移出', async () => {
    other('x', { deleted_at: stamp() }); await poll()
    tick(MIN)
    other('x', { deleted_at: null }); await poll()
    ds.updateGroup('g', { name: '改名' })
    await push(); await poll()
    expect(row('sibling_groups', 'g').bookmark_ids).toEqual(['x'])
    expect(ds.groupMap.g.bookmarkIds).toEqual(['x'])
  })
})

describe('第 5 类：同一项两端都改，提示冲突', () => {
  it.each([-1000, 30_000])('书签标题，他端时间差 %d 毫秒', async (d) => {
    other('x', { title: '他端标题' }, Date.now() + d)
    ds.updateBookmark('x', { title: '本机标题' })
    await push()
    expect(row('bookmarks', 'x').title).toBe('他端标题')
    expect(ds.bookmarkMap.x.title).toBe('本机标题')
    expect(conflicts()).toHaveLength(1)
  })

  it('刷新后（标记从落盘恢复）仍认得出冲突', async () => {
    ds.updateBookmark('x', { title: '本机标题' })
    persistDirty(ds)
    ds.drainDirtyIds(); ds.drainChangedFields()
    restoreDirty(ds)
    other('x', { title: '他端标题' }, Date.now() - 1000)
    await push()
    expect(conflicts()).toHaveLength(1)
    expect(row('bookmarks', 'x').title).toBe('他端标题')
  })

  it('改成了一样的内容不算冲突', async () => {
    other('x', { title: '同' })
    ds.updateBookmark('x', { title: '同' })
    await push()
    expect(conflicts()).toHaveLength(0)
  })

  it('本机连续改两次、第一次已写进云端但没收到回应：不把自己当成他端', async () => {
    ds.updateBookmark('x', { title: '一' })
    await enqueueDirtyAsOps()
    other('x', { title: '一' })
    tick(1000)
    ds.updateBookmark('x', { title: '二' })
    await push()
    expect(conflicts()).toHaveLength(0)
    expect(row('bookmarks', 'x').title).toBe('二')
  })

  it('保留本机：只有冲突的那项以本机为准，他端改的别的内容不丢', async () => {
    other('x', { title: '他端标题', notes: '他端备注' })
    ds.updateBookmark('x', { title: '本机标题' })
    await push()
    resolveConflict('x', true, 'bookmark')
    await push(); await poll()
    expect(row('bookmarks', 'x')).toMatchObject({ title: '本机标题', notes: '他端备注' })
    expect(conflicts()).toHaveLength(0)
  })

  it('使用云端：本机修改放弃，之后不再重复提示', async () => {
    other('x', { title: '他端标题' })
    ds.updateBookmark('x', { title: '本机标题' })
    await push()
    resolveConflict('x', false, 'bookmark')
    await flush()
    await push(); await poll()
    expect(ds.bookmarkMap.x.title).toBe('他端标题')
    expect(row('bookmarks', 'x').title).toBe('他端标题')
    expect(conflicts()).toHaveLength(0)
  })

  it('组笔记正文两端都改', async () => {
    other('g', { notes: `<p>他端 ${card('x')}</p>` }, Date.now() - 1000, 'sibling_groups')
    ds.updateGroup('g', { notes: `<p>本机 ${card('x')}</p>` })
    await push()
    expect(conflicts()).toHaveLength(1)
    expect(row('sibling_groups', 'g').notes).toContain('他端')
  })

  it('一端改正文、另一端移出书签：正文与移出都生效，不提示', async () => {
    other('g', { notes: `<p>他端正文 ${card('x')}</p>` }, Date.now() - 1000, 'sibling_groups')
    ds.updateGroup('g', { notes: '<p>旧</p>', bookmarkIds: [] })
    await push(); await poll()
    expect(conflicts()).toHaveLength(0)
    for (const notes of [row('sibling_groups', 'g').notes, ds.groupMap.g.notes]) {
      expect(notes).toContain('他端正文')
      expect(notes).not.toContain('data-bm-id')
    }
    expect(row('sibling_groups', 'g').bookmark_ids).toEqual([])
  })

  it('只是顺序不同不打断用户', async () => {
    other('x', { order: 5 })
    ds.updateBookmark('x', { order: 9 })
    await push()
    expect(conflicts()).toHaveLength(0)
    expect(row('bookmarks', 'x').order).toBe(9)
  })

  it('没动过的属性不会因为整份保存被当成改动', async () => {
    ds.updateBookmark('x', { attributes: { a: true } }); await push(); await poll()
    tick(MIN)
    other('x', { attributes: { a: true, b: true } })
    ds.updateBookmark('x', { title: '新', attributes: { a: true } })
    await push()
    expect(conflicts()).toHaveLength(0)
    expect(row('bookmarks', 'x').attributes).toEqual({ a: true, b: true })
  })
})

describe('第 6 类：一端删除、另一端还在改，提示冲突', () => {
  it('他端删了、本机改备注：保留本机可把它救回来', async () => {
    other('x', { deleted_at: stamp() }, Date.now() - 1000)
    ds.updateBookmark('x', { notes: '本机备注' })
    await push(); await poll()
    expect(ds.bookmarkMap.x.deletedAt).toBeFalsy()
    expect(conflicts()).toHaveLength(1)
    resolveConflict('x', true, 'bookmark')
    await push(); await poll()
    expect(row('bookmarks', 'x')).toMatchObject({ deleted_at: null, notes: '本机备注' })
    expect(ds.bookmarkMap.x.deletedAt).toBeFalsy()
  })

  it('选「使用云端」则进回收站', async () => {
    other('x', { deleted_at: stamp() }, Date.now() - 1000)
    ds.updateBookmark('x', { notes: '本机备注' })
    await push()
    resolveConflict('x', false, 'bookmark')
    await flush(); await poll()
    expect(ds.bookmarkMap.x.deletedAt).toBeTruthy()
    expect(row('bookmarks', 'x').deleted_at).toBeTruthy()
  })

  it('本机删了、他端刚改过内容', async () => {
    other('x', { notes: '他端备注' }, Date.now() - 1000)
    ds.deleteBookmark('x')
    await push()
    expect(row('bookmarks', 'x').deleted_at).toBeFalsy()
    expect(conflicts().map(c => c.id)).toEqual(['x'])
  })

  it('本机只调了顺序：直接跟着删除', async () => {
    other('x', { deleted_at: stamp() }, Date.now() - 1000)
    ds.updateBookmark('x', { order: 3 })
    await push(); await poll()
    expect(ds.bookmarkMap.x.deletedAt).toBeTruthy()
    expect(conflicts()).toHaveLength(0)
  })
})

describe('上传前核对的请求量', () => {
  it('只读涉及的表；新建与彻底删除不多读', async () => {
    ds.updateBookmark('x', { title: '新' })
    await push()
    expect(selects).toEqual(['bookmarks'])
    selects = []
    ds.permanentDeleteBookmark('y')
    await push()
    expect(selects).toEqual([])
  })
})

// ── 第三轮审查 ──

const cat = (id: string) => ({ id, name: id, icon: '', color: '', order: 1, updatedAt: 1000 })
const addCat = (id: string) => write('categories', id, toRemoteRow('category', { ...cat(id), _userId: USER }, true) as never)

describe('他端刚建的分类 / 父书签，本机还没拉到', () => {
  beforeEach(async () => {
    addCat('c1')
    await pullChanges()
    expect(ds.categoryMap.c1).toBeTruthy()
    tick(5 * MIN)
  })

  it.each(['push', 'poll'] as const)('他端把书签和组移进新分类，本机改别的内容：不会被打回未分类（%s）', async (how) => {
    addCat('c9')
    other('x', { category_id: 'c9' }); other('g', { category_id: 'c9' }, Date.now(), 'sibling_groups')
    ds.updateBookmark('x', { title: '新' }); ds.updateGroup('g', { name: '新组名' })
    await (how === 'push' ? push() : poll())
    await poll()
    expect(row('bookmarks', 'x')).toMatchObject({ category_id: 'c9', title: '新' })
    expect(row('sibling_groups', 'g')).toMatchObject({ category_id: 'c9', name: '新组名' })
    expect(ds.bookmarkMap.x.categoryId).toBe('c9')
  })

  it('他端把书签放进新建的父书签下', async () => {
    write('bookmarks', 'p', { ...row('bookmarks', 'y'), title: '父' })
    other('x', { parent_id: 'p' })
    ds.updateBookmark('x', { title: '新' })
    await push(); await poll()
    expect(row('bookmarks', 'x')).toMatchObject({ parent_id: 'p', title: '新' })
    expect(ds.bookmarkMap.x.parentId).toBe('p')
  })

  it('同一轮拉取里分类先读完、他端随后才新建并移入', async () => {
    const real = port.selectSince
    let first = true
    setSyncRemotePort({ ...port, selectSince: async (t, u, since) => {
      if (t !== 'categories') for (let i = 0; i < 5; i++) await Promise.resolve()
      const r = await real(t, u, since)
      if (t === 'categories' && first) { first = false; addCat('c9'); other('x', { category_id: 'c9' }) }
      return r
    } })
    await poll(); await poll()
    expect(ds.bookmarkMap.x.categoryId).toBe('c9')
    expect(row('bookmarks', 'x').category_id).toBe('c9')
  })
})

describe('不把本机自己的写入当成他端修改', () => {
  it('连续打字：上传时带走的是最新笔记，接着写不会误报冲突', async () => {
    ds.updateGroup('g', { notes: '<p>一</p>' })
    await enqueueDirtyAsOps()
    ds.updateGroup('g', { notes: '<p>一二</p>' })
    await pushFromQueue()
    expect(row('sibling_groups', 'g').notes).toBe('<p>一二</p>')
    tick(1000)
    ds.updateGroup('g', { notes: '<p>一二三</p>' })
    await push()
    expect(conflicts()).toHaveLength(0)
    expect(row('sibling_groups', 'g').notes).toBe('<p>一二三</p>')
  })

  it('上传途中接着写的内容已一并带上去：他端随后改了，直接收下，不误报冲突', async () => {
    ds.updateGroup('g', { notes: '<p>一</p>' })
    await enqueueDirtyAsOps()
    ds.updateGroup('g', { notes: '<p>一二</p>' })
    await pushFromQueue()
    tick(MIN)
    other('g', { notes: '<p>他端</p>' }, Date.now(), 'sibling_groups')
    await push(); await poll()
    expect(conflicts()).toHaveLength(0)
    expect(ds.groupMap.g.notes).toBe('<p>他端</p>')
    expect(row('sibling_groups', 'g').notes).toBe('<p>他端</p>')
  })

  it('另一个标签页替本页推完之后，他端的新修改照常收下', async () => {
    ds.updateBookmark('x', { title: '一' })
    await enqueueDirtyAsOps()
    other('x', { title: '一' }); await clearAllSyncOps() // 另一个标签页推完并出队
    tick(MIN)
    other('x', { title: '二' })
    await pullChanges()
    expect(conflicts()).toHaveLength(0)
    expect(ds.bookmarkMap.x.title).toBe('二')
  })
})

describe('冲突挂着的时候', () => {
  const clash = async () => {
    other('x', { title: '他端一' })
    ds.updateBookmark('x', { title: '本机' })
    await push()
    expect(conflicts()).toHaveLength(1)
  }

  it('继续编辑同一条：新的修改不会被放回队尾的旧修改盖掉', async () => {
    await clash()
    ds.updateBookmark('x', { title: '本机更新' })
    await Promise.all([pushFromQueue(), enqueueDirtyAsOps()])
    await flush()
    const ops = await drainSyncOps()
    expect(ops[ops.length - 1].data!.title).toBe('本机更新')
  })

  it('他端又改了一次：选「使用云端」拿到的是最新一版', async () => {
    await clash()
    tick(MIN); other('x', { title: '他端二', notes: '他端备注' }); await poll()
    tick(5 * MIN); await poll()
    resolveConflict('x', false, 'bookmark')
    expect(ds.bookmarkMap.x).toMatchObject({ title: '他端二', notes: '他端备注' })
  })

  it('他端改成了和本机一样：横幅自动消失，其余修改照常上传', async () => {
    await clash()
    ds.updateBookmark('x', { notes: '备注' })
    tick(MIN); other('x', { title: '本机' })
    await poll(); await poll()
    expect(conflicts()).toHaveLength(0)
    expect(row('bookmarks', 'x').notes).toBe('备注')
  })

  it('选「保留本地」后、上传前他端又改了别的内容：不会丢', async () => {
    await clash()
    resolveConflict('x', true, 'bookmark')
    other('x', { notes: '他端备注' }, Date.now() - 1000)
    await push(); await poll()
    expect(row('bookmarks', 'x')).toMatchObject({ title: '本机', notes: '他端备注' })
    expect(conflicts()).toHaveLength(0)
  })

  it('他端删除、选「使用云端」：组里也不再留着它；子书签回到顶层', async () => {
    ds.updateBookmark('y', { parentId: 'x' }); await push(); await poll()
    tick(5 * MIN)
    other('x', { deleted_at: stamp() }, Date.now() - 1000)
    ds.updateBookmark('x', { notes: '本机备注' })
    await push()
    expect(conflicts()).toHaveLength(1)
    resolveConflict('x', false, 'bookmark'); await flush()
    expect(ds.bookmarkMap.x.deletedAt).toBeTruthy()
    expect(ds.groupMap.g.bookmarkIds).toEqual([])
    expect(ds.filteredBookmarks.map(b => b.id)).toContain('y')
  })

  it('本机删除、选「使用云端」：书签回来，并回到原来的组', async () => {
    other('x', { notes: '他端备注' }, Date.now() - 1000)
    ds.deleteBookmark('x')
    await push()
    resolveConflict('x', false, 'bookmark'); await flush()
    await push(); await poll()
    expect(ds.bookmarkMap.x.deletedAt).toBeFalsy()
    expect(ds.bookmarkMap.x.notes).toBe('他端备注')
    expect(row('bookmarks', 'x').deleted_at).toBeFalsy()
    expect(ds.groupMap.g.bookmarkIds).toEqual(['x'])
  })
})

describe('标签', () => {
  it.each(['push', 'poll'] as const)('两端给同一书签加不同标签：都留下，不提示（%s）', async (how) => {
    ds.updateBookmark('x', { attributes: { a: true, b: true } }); await push(); await poll()
    tick(5 * MIN)
    other('x', { attributes: { a: true, b: true, c: true } })
    ds.updateBookmark('x', { attributes: { a: true, d: true } })
    await (how === 'push' ? push() : poll())
    await poll()
    expect(conflicts()).toHaveLength(0)
    const on = (o: unknown) => Object.entries(o as object).filter(([, v]) => v).map(([k]) => k).sort()
    expect(on(row('bookmarks', 'x').attributes)).toEqual(['a', 'c', 'd'])
    expect(on(ds.bookmarkMap.x.attributes)).toEqual(['a', 'c', 'd'])
  })
})
