/**
 * 增量拉取按服务器写入时间推进（2026-12-25 同步审查第 3 条）
 *
 * 离线几小时后才上传的修改，带的是当时的编辑时间；一直开着的设备若按编辑时间筛选就永远拉不到。
 * 假云端做在 rdb 这一层，并像线上触发器一样在每次写入时盖服务器时间，断言最终收敛结果。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useDataStore } from '../../stores/data.js'
import { useSyncStore } from '../../stores/sync.js'
import { useAuthStore } from '../../stores/auth.js'
import { clearAllSyncOps } from '../../stores/storage.js'
import { pullChanges } from '../../composables/domain/syncPull.js'
import { setSyncRemotePort } from '../../composables/domain/syncRemotePort.js'
import { createCloudBaseSyncPort } from '../../composables/domain/syncRemotePort.cloudbase.js'
import { useCloudSync, __testPendingSync } from '../../composables/domain/useCloudSync.js'
import { __resetDeadUpserts } from '../../composables/domain/syncPush.js'
import { recordSyncSuccess } from '../../composables/domain/syncCircuit.js'
import { toRemoteRow } from '../../composables/domain/useSyncMapping.js'
import type { RdbClient } from '../../lib/cloudbase.js'
import type { EntityType } from '../../types.js'

const USER = 'u-cursor'
const SEC = 1000
const MIN = 60 * SEC
const HOUR = 60 * MIN
const TABLE = {
  bookmark: 'bookmarks', group: 'sibling_groups', category: 'categories', attribute: 'custom_attributes',
} as const
type Row = Record<string, unknown> & { id: string }

/** 服务器时钟独立于设备时钟 */
let serverNow = 0
const stamp = (at = serverNow) => new Date(at).toISOString().replace('Z', '000+00:00')

function createDb() {
  const tables: Record<string, Map<string, Row>> = Object.fromEntries(Object.values(TABLE).map(t => [t, new Map()]))
  const stats = { rows: 0, fail: false }
  // 与 PG 一致：时间列按时刻比较，不按字符串
  const val = (col: string, v: unknown) => (col === 'updated_at' ? Date.parse(String(v)) : v) as number
  const from = (name: string) => {
    const t = tables[name] ?? new Map<string, Row>()
    const filters: Array<(r: Row) => boolean> = []
    const orders: string[] = []
    let range: [number, number] | null = null
    let head = false
    let write: ((hit: Row[]) => number) | null = null
    const q: Record<string, unknown> = {}
    const chain = (f: (...a: never[]) => void) => (...a: unknown[]) => { f(...a as never[]); return q }
    Object.assign(q, {
      select: chain((_c: string, o?: { head?: boolean }) => { head = !!o?.head }),
      eq: chain((c: string, v: unknown) => { filters.push(r => r[c] === v) }),
      in: chain((c: string, v: unknown[]) => { filters.push(r => v.includes(r[c])) }),
      gt: chain((c: string, v: unknown) => { filters.push(r => r[c] != null && val(c, r[c]) > val(c, v)) }),
      not: chain((c: string) => { filters.push(r => r[c] != null) }),
      order: chain((c: string) => { orders.push(c) }),
      range: chain((a: number, b: number) => { range = [a, b] }),
      upsert: chain((p: Row | Row[]) => {
        write = () => {
          const rows = Array.isArray(p) ? p : [p]
          for (const r of rows) t.set(r.id, { ...t.get(r.id), ...r, updated_at: stamp() })
          return rows.length
        }
      }),
      update: chain((p: Partial<Row>) => {
        write = (hit) => { for (const r of hit) t.set(r.id, { ...r, ...p, updated_at: stamp() }); return hit.length }
      }),
      delete: chain(() => { write = (hit) => { for (const r of hit) t.delete(r.id); return hit.length } }),
      then: (ok: (v: unknown) => unknown, bad: (e: unknown) => unknown) => Promise.resolve().then(() => {
        if (stats.fail) return { data: null, error: { message: '500' } }
        let rows = [...t.values()].filter(r => filters.every(f => f(r)))
        if (write) return { data: null, error: null, count: write(rows) }
        if (head) return { data: null, error: null, count: rows.length }
        rows.sort((a, b) => {
          for (const c of orders) if (a[c] !== b[c]) return val(c, a[c]) < val(c, b[c]) ? -1 : 1
          return 0
        })
        if (range) rows = rows.slice(range[0], range[1] + 1)
        stats.rows += rows.length
        return { data: rows.map(r => ({ ...r })), error: null }
      }).then(ok, bad),
    })
    return q
  }
  let version = 0
  const rpc = async (name: string, { p_since }: { p_since: string }) => {
    if (name !== 'sync_delta_v1') throw Error(name)
    if (stats.fail) return { data: null, error: { message: '500' } }
    const data: Record<string, unknown> = { owner: USER, tag: String(++version) }
    for (const table of Object.values(TABLE)) {
      const rows = [...tables[table].values()].filter(r =>
        r.user_id === USER && val('updated_at', r.updated_at) > Date.parse(p_since))
      data[table] = rows.length > 64 ? null : rows.map(r => ({ ...r }))
      if (data[table]) stats.rows += rows.length
    }
    return { data, error: null }
  }
  return { client: { from, rpc } as unknown as RdbClient, tables, stats }
}

const base = { icon: '', order: 0, attributes: {}, categoryId: 'uncategorized', isExpanded: false, useCount: 0 }
const items: Record<EntityType, (id: string, name: string, updatedAt: number) => Record<string, unknown>> = {
  bookmark: (id, title, updatedAt) => ({
    ...base, id, title, url: `https://${id}.example`, username: '', password: '', notes: '', parentId: null,
    createdAt: 1000, updatedAt,
  }),
  group: (id, name, updatedAt) => ({
    ...base, id, name, attributes: { isGroup: true }, bookmarkIds: [], notes: '', isPublic: false, updatedAt,
  }),
  category: (id, name, updatedAt) => ({ id, name, icon: '', color: '', order: 5, updatedAt }),
  attribute: (id, name, updatedAt) => ({ id, name, type: 'boolean', updatedAt }),
}

let db: ReturnType<typeof createDb>
let ds: ReturnType<typeof useDataStore>
let sync: ReturnType<typeof useCloudSync>

/** 他端把一条数据写上云：编辑时间可以很早，写入时间是服务器此刻 */
const remoteWrite = (type: EntityType, item: Record<string, unknown>, committedAt = serverNow) => {
  const row = toRemoteRow(type, { ...item, _userId: USER } as never, true) as unknown as Row
  db.tables[TABLE[type]].set(row.id, { deleted_at: null, ...row, updated_at: stamp(committedAt) })
}
/** 现实时间流逝：服务器与设备（含单调计时）一起走 */
const pass = async (ms: number) => { serverNow += ms; await vi.advanceTimersByTimeAsync(ms) }
const local = (type: EntityType, id: string) => {
  const list = { bookmark: ds.bookmarks, group: ds.siblingGroups, category: ds.categories, attribute: ds.customAttributes }[type]
  const x = (list as unknown as Array<Record<string, unknown>>).find(i => i.id === id)
  return x && { name: x.title ?? x.name, deleted: !!x.deletedAt }
}
const TYPES = Object.keys(TABLE) as EntityType[]

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await clearAllSyncOps()
  __testPendingSync.clear()
  __resetDeadUpserts()
  recordSyncSuccess()
  ;(useAuthStore() as unknown as { user: unknown }).user = { id: USER, email: 's@example.com' }
  serverNow = Date.now()
  db = createDb()
  setSyncRemotePort(createCloudBaseSyncPort(db.client))
  sync = useCloudSync()
  ds = useDataStore()
  ds.bookmarks = []; ds.siblingGroups = []; ds.customAttributes = []
  ds._syncMaps()
  for (const type of TYPES) remoteWrite(type, items[type]('x', '旧', serverNow - 9 * HOUR), serverNow - 9 * HOUR)
  expect(await pullChanges()).toBe(true)
  ds.drainDirtyIds(); ds.drainNewIds(); ds.drainDeletedIds(); ds.drainChangedFields()
  await clearAllSyncOps()
  // 页面一直开着
  for (let i = 0; i < 3; i++) { await pass(30 * MIN); expect(await pullChanges()).toBe(true) }
})

afterEach(() => {
  sync.destroyOnlineListener()
  setSyncRemotePort(null)
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('他端离线几小时后才上传，常开设备也能拉到', () => {
  it.each(TYPES)('修改（%s）', async (type) => {
    remoteWrite(type, items[type]('x', '离线改', Date.now() - 60 * MIN))
    await pass(MIN)
    await pullChanges()
    expect(local(type, 'x')).toEqual({ name: '离线改', deleted: false })
  })

  it.each(TYPES)('新增（%s）', async (type) => {
    remoteWrite(type, items[type]('n', '离线新增', Date.now() - 60 * MIN))
    await pass(MIN)
    await pullChanges()
    expect(local(type, 'n')).toEqual({ name: '离线新增', deleted: false })
  })

  it.each(TYPES)('删除（%s）', async (type) => {
    const at = Date.now() - 60 * MIN
    remoteWrite(type, { ...items[type]('x', '旧', at), deletedAt: at })
    await pass(MIN)
    await pullChanges()
    expect(local(type, 'x')?.deleted).toBe(true)
  })

  it('本机随后改同一个组：不把他端离线时移出的成员带回去', async () => {
    const g = (bookmarkIds: string[], at: number) => ({ ...items.group('g', '组', at), bookmarkIds })
    remoteWrite('group', g(['a', 'b', 'm'], Date.now()))
    await pullChanges()
    await pass(30 * MIN)
    await pullChanges()
    remoteWrite('group', g(['a', 'b'], Date.now() - 20 * MIN))
    ds.updateGroup('g', { bookmarkIds: ['a', 'b', 'm', 'n'] })
    void sync.debouncedSync()
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 40; j++) await new Promise(r => setImmediate(r))
      await vi.advanceTimersByTimeAsync(1100)
    }
    for (let j = 0; j < 40; j++) await new Promise(r => setImmediate(r))
    expect(db.tables.sibling_groups.get('g')?.bookmark_ids).toEqual(['a', 'b', 'n'])
  })
})

describe('拉取进度只认服务器时间', () => {
  it.each([['快', 24], ['慢', -24]])('本机时钟%s一天，仍能拉到他端新写入', async (_n, hours) => {
    vi.setSystemTime(Date.now() + hours * HOUR)
    await pullChanges()
    remoteWrite('bookmark', items.bookmark('n', '新增', serverNow))
    await pass(MIN)
    await pullChanges()
    expect(local('bookmark', 'n')?.name).toBe('新增')
  })

  it('电脑睡眠期间计时停走：醒来后不漏', async () => {
    serverNow += 5 * HOUR // 本机的两个时钟都没走
    remoteWrite('bookmark', items.bookmark('n', '睡眠期间', serverNow - 4 * HOUR), serverNow - HOUR)
    await pullChanges()
    expect(local('bookmark', 'n')?.name).toBe('睡眠期间')
  })

  it('上一轮拉取时还没写完的数据，下一轮补上', async () => {
    const begun = serverNow
    await pass(20 * SEC)
    await pullChanges()
    remoteWrite('bookmark', items.bookmark('n', '晚到', begun - HOUR), begun)
    await pass(MIN)
    await pullChanges()
    expect(local('bookmark', 'n')?.name).toBe('晚到')
  })

  it('拉取失败不推进进度', async () => {
    remoteWrite('bookmark', items.bookmark('n', '失败期间', Date.now() - HOUR))
    db.stats.fail = true
    for (let i = 0; i < 5; i++) { await pass(MIN); expect(await pullChanges()).toBe(false) }
    db.stats.fail = false
    await pullChanges()
    expect(local('bookmark', 'n')?.name).toBe('失败期间')
  })

  it('换账号后从头拉取', async () => {
    remoteWrite('bookmark', items.bookmark('n', '很早写入', serverNow - 8 * HOUR), serverNow - 8 * HOUR)
    useSyncStore().resetSyncState()
    await pullChanges()
    expect(local('bookmark', 'n')?.name).toBe('很早写入')
  })

  it('大量导入后不会每分钟重复下载', async () => {
    for (let i = 0; i < 1500; i++) remoteWrite('bookmark', items.bookmark(`i${i}`, `t${i}`, Date.now()))
    await pullChanges()
    expect(ds.bookmarks.length).toBe(1501)
    for (let i = 0; i < 3; i++) { await pass(MIN); await pullChanges() }
    db.stats.rows = 0
    for (let i = 0; i < 3; i++) { await pass(MIN); await pullChanges() }
    expect(db.stats.rows).toBe(0)
  })

  it('没有服务器时间的行也能被首轮拉到', async () => {
    remoteWrite('bookmark', items.bookmark('n', '无写入时间', 0))
    db.tables.bookmarks.get('n')!.updated_at = null
    db.tables.bookmarks.get('n')!.updated_at_num = 0
    useSyncStore().resetSyncState()
    await pullChanges()
    expect(local('bookmark', 'n')?.name).toBe('无写入时间')
  })
})
