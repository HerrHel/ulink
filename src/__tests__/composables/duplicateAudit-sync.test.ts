/**
 * 书签重复审查（2026-12-25）· 同步部分：把「现在就是这样」的行为钉下来，供修复前对照。
 *
 * 用例名带【现状】的断言的是有问题的当前行为，修复时应改成期望行为，不是要保留的约定。
 * 云端用内存 port（与 syncFuzz 同一做法），另一台设备的写入直接写云端。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useDataStore } from '../../stores/data.js'
import { useAuthStore } from '../../stores/auth.js'
import { clearAllSyncOps } from '../../stores/storage.js'
import { mergeTabs, idsOf } from '../../stores/tabMerge.js'
import { enqueueDirtyAsOps, pushFromQueue, __resetDeadUpserts } from '../../composables/domain/syncPush.js'
import { clearAllDeadDeletes } from '../../composables/domain/syncPending.js'
import { pullChanges } from '../../composables/domain/syncPull.js'
import { setSyncRemotePort, type SyncRemotePort } from '../../composables/domain/syncRemotePort.js'
import { useCloudSync, __testPendingSync, __resetInitialSync } from '../../composables/domain/useCloudSync.js'
import { toRemoteRow } from '../../composables/domain/useSyncMapping.js'
import { __resetSyncCircuit } from '../../composables/domain/syncCircuit.js'
import { clearGroupBases } from '../../lib/groupMembers.js'
import { buildSeedDefaults } from '../../config/constants.js'

const USER = 'u-dup'
const MIN = 60_000
type Row = Record<string, unknown> & { id: string }
const tables: Record<string, Map<string, Row>> = {}
const write = (t: string, id: string, patch: Record<string, unknown>) =>
  tables[t].set(id, { ...tables[t].get(id), ...patch, id, updated_at: new Date(Date.now()).toISOString() })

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
const bm = (id: string, url: string, extra: Record<string, unknown> = {}) => ({
  id, title: id, url, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized', parentId: null,
  order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: Date.now(), updatedAt: Date.now(), ...extra,
})
/** 另一台设备存下并已上云 */
const cloudAdd = (id: string, url: string, extra: Record<string, unknown> = {}) =>
  write('bookmarks', id, toRemoteRow('bookmark', { ...bm(id, url, extra), _userId: USER }, true) as never)
const tick = (ms: number) => vi.setSystemTime(Date.now() + ms)
const flush = async () => { for (let i = 0; i < 40; i++) await vi.advanceTimersByTimeAsync(10) }
const pushNow = async () => { const p = sync.syncImmediate(); await flush(); return p }
const poll = async () => { await enqueueDirtyAsOps(); if (await pullChanges()) await pushFromQueue() }
const aliveCloud = () => [...tables.bookmarks.values()].filter(r => !r.deleted_at).map(r => r.id).sort()
const aliveLocal = () => ds.bookmarks.filter(b => !b.deletedAt).map(b => b.id).sort()

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  localStorage.clear()
  await clearAllSyncOps()
  __testPendingSync.clear(); __resetDeadUpserts(); clearAllDeadDeletes(); __resetSyncCircuit(); __resetInitialSync(); clearGroupBases()
  for (const t of ['bookmarks', 'sibling_groups', 'categories', 'custom_attributes']) tables[t] = new Map()
  ;(useAuthStore() as unknown as { user: unknown }).user = { id: USER, email: 's@example.com' }
  setSyncRemotePort(port)
  sync = useCloudSync()
  ds = useDataStore()
  ds.bookmarks = []; ds.siblingGroups = []; ds.categories = []; ds.customAttributes = []
  ds._syncMaps()
})

afterEach(() => {
  sync.destroyOnlineListener()
  setSyncRemotePort(null)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('同步造出重复', () => {
  it('【现状】两台设备都在线，另一台刚存、本机还没拉到就存同一网址 → 两份都留下，之后也不再收敛', async () => {
    expect(await pullChanges()).toBe(true)
    tick(10_000)
    cloudAdd('other', 'https://a.example/x')
    tick(10_000)
    ds.addBookmark(bm('mine', 'https://a.example/x') as never)
    await pushNow()
    for (let i = 0; i < 3; i++) { tick(MIN); await poll() }
    expect(aliveCloud()).toEqual(['mine', 'other'])
    expect(aliveLocal()).toEqual(['mine', 'other'])
  })

  it('离线存、联网后先拉再推：内容一致时会收敛成一份', async () => {
    expect(await pullChanges()).toBe(true)
    tick(MIN)
    cloudAdd('other', 'https://a.example/x', { title: 'T' })
    ds.addBookmark(bm('mine', 'https://a.example/x/', { title: 'T' }) as never)
    tick(MIN); await poll()
    tick(MIN); await poll()
    expect(aliveCloud()).toEqual(['mine'])
    expect(aliveLocal()).toEqual(['mine'])
  })

  it.each([
    ['http / https', 'http://a.example/x'],
    ['www', 'https://www.a.example/x'],
    ['跟踪参数', 'https://a.example/x?utm_source=wx'],
  ])('【现状】离线存、联网后先拉再推：只差 %s → 留下两份', async (_n, url) => {
    expect(await pullChanges()).toBe(true)
    tick(MIN)
    cloudAdd('other', 'https://a.example/x', { title: 'T' })
    ds.addBookmark(bm('mine', url, { title: 'T' }) as never)
    tick(MIN); await poll()
    tick(MIN); await poll()
    expect(aliveCloud()).toEqual(['mine', 'other'])
  })

  it('【现状】两个标签页各存同一网址，保存时合并 → 两份都留下', () => {
    const base = { bookmarks: [], siblingGroups: [], categories: [], customAttributes: [] }
    const tab = (id: string) => ({ ...base, bookmarks: [bm(id, 'https://a.example/x')] }) as never
    expect(mergeTabs(tab('t1'), tab('t2'), idsOf(base)).bookmarks.map(b => b.id).sort()).toEqual(['t1', 't2'])
  })

  it('示例书签在多台设备上用固定 id，不会成倍出现', () => {
    const ids = (d: { bookmarks: Array<{ id: string }> }) => d.bookmarks.map(b => b.id)
    expect(ids(buildSeedDefaults())).toEqual(ids(buildSeedDefaults()))
    expect(new Set(ids(buildSeedDefaults())).size).toBe(ids(buildSeedDefaults()).length)
  })
})

describe('同步自动去重不删有差别的那份（2026-12-25 修复）', () => {
  const RICH = { username: 'me', password: 'cHc=', notes: '重要备注', attributes: { ai: true }, pinnedAt: 5 }
  const settle = async () => { for (let i = 0; i < 3; i++) { await poll(); tick(MIN) } }
  const bothKept = (...ids: string[]) => {
    expect(aliveCloud()).toEqual([...ids].sort())
    expect(aliveLocal()).toEqual([...ids].sort())
  }

  it('云端旧书签带账号密码备注，本机是空白新书签 → 两份都留，旧的内容完好', async () => {
    cloudAdd('rich', 'https://a.example/x', RICH)
    tick(MIN)
    ds.addBookmark(bm('bare', 'https://a.example/x', { title: 'rich' }) as never)
    await settle()
    bothKept('bare', 'rich')
    expect(ds.bookmarkMap.rich).toMatchObject(RICH)
  })

  it('同一网址、不同账号 → 两份都留', async () => {
    cloudAdd('work', 'https://a.example/login', { title: 'T', username: 'work' })
    tick(MIN)
    ds.addBookmark(bm('home', 'https://a.example/login', { title: 'T', username: 'home' }) as never)
    await settle()
    bothKept('home', 'work')
  })

  it('内容相同但云端那份在组里、有子书签 → 两份都留，关系不断', async () => {
    cloudAdd('old', 'https://a.example', { title: 'T' })
    cloudAdd('child', 'https://a.example/docs', { parentId: 'old' })
    write('sibling_groups', 'g', toRemoteRow('group', {
      id: 'g', name: '组', categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false, attributes: {},
      bookmarkIds: ['old'], notes: '', useCount: 0, updatedAt: Date.now(), _userId: USER,
    }, true) as never)
    tick(MIN)
    ds.addBookmark(bm('new', 'https://a.example', { title: 'T' }) as never)
    await settle()
    bothKept('child', 'new', 'old')
    expect(ds.groupMap.g.bookmarkIds).toEqual(['old'])
    expect(ds.bookmarkMap.child.parentId).toBe('old')
  })

  it('新设备自带的示例书签不再顶掉用户自己存的同网址书签', async () => {
    const seed = buildSeedDefaults().bookmarks.find(b => b.id === 'b1')!
    ds.bookmarks = [seed]; ds._syncMaps()
    cloudAdd('my-github', seed.url, RICH)
    const p = sync.initialSync(); await flush(); await p
    bothKept('b1', 'my-github')
  })

  it('本机原有书签又存一条只差末尾斜杠的，他端改了旧的 → 旧的照常更新，两份都留', async () => {
    cloudAdd('old', 'https://a.example/x', RICH)
    expect(await pullChanges()).toBe(true)
    ds.addBookmark(bm('slash', 'https://a.example/x/') as never)
    tick(MIN)
    write('bookmarks', 'old', { title: '改过', updated_at_num: Date.now() })
    tick(MIN); await settle()
    bothKept('old', 'slash')
    expect(ds.bookmarkMap.old.title).toBe('改过')
  })
})
