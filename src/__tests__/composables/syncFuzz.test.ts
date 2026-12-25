/**
 * 同步随机场景测试（2026-12-25 第三轮审查）
 *
 * 本机与他端按随机顺序编辑、断网、上传、拉取、边传边写、解决冲突，最后核对：
 * 两边内容一致；没有同时改过的字段等于最后写入的值；同一字段两端都改过的，必须问过用户。
 * 默认 60 个种子；深度排查用 LV_FUZZ_N=2000 npx vitest run <本文件>。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { useDataStore } from '../../stores/data.js'
import { useSyncStore } from '../../stores/sync.js'
import { useAuthStore } from '../../stores/auth.js'
import { clearAllSyncOps, drainSyncOps } from '../../stores/storage.js'
import { enqueueDirtyAsOps, pushFromQueue, __resetDeadUpserts } from '../../composables/domain/syncPush.js'
import { clearAllDeadDeletes } from '../../composables/domain/syncPending.js'
import { pullChanges } from '../../composables/domain/syncPull.js'
import { setSyncRemotePort, type SyncRemotePort } from '../../composables/domain/syncRemotePort.js'
import { useCloudSync, __testPendingSync, __resetInitialSync } from '../../composables/domain/useCloudSync.js'
import { resolveConflict } from '../../composables/domain/useSyncConflict.js'
import { toRemoteRow } from '../../composables/domain/useSyncMapping.js'
import { __resetSyncCircuit } from '../../composables/domain/syncCircuit.js'
import { clearGroupBases } from '../../lib/groupMembers.js'

const USER = 'u-fuzz'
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

/** mulberry32：固定种子，失败可复现 */
const rng = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
const FIELDS = [
  { t: 'bookmarks', id: 'x', f: 'title', col: 'title' }, { t: 'bookmarks', id: 'x', f: 'notes', col: 'notes' },
  { t: 'bookmarks', id: 'x', f: 'url', col: 'url' }, { t: 'bookmarks', id: 'y', f: 'title', col: 'title' },
  { t: 'sibling_groups', id: 'g', f: 'name', col: 'name' }, { t: 'sibling_groups', id: 'g', f: 'notes', col: 'notes' },
] as const
const SEEDS = Number(process.env.LV_FUZZ_N) || 60
const FROM = Number(process.env.LV_FUZZ_FROM) || 1

describe('随机场景：两端最终一致，且没有修改被静默丢掉', () => {
  it.each(Array.from({ length: SEEDS }, (_, i) => i + FROM))('种子 %d', async (seed) => {
    const rand = rng(seed)
    const pick = <T,>(a: readonly T[]): T => a[Math.floor(rand() * a.length)]
    const log: string[] = []
    let n = 0
    /** 每个字段：最后写的值、本机未上云、他端未被本机看到、是否同时改过 */
    const st = FIELDS.map(() => ({ last: null as string | null, mine: false, theirs: false, both: false, asked: false }))
    const local = (i: number) => { const x = FIELDS[i]; return String((x.t === 'bookmarks' ? ds.bookmarkMap[x.id] : ds.groupMap[x.id])[x.f as never] ?? '') }
    const cloud = (i: number) => String(row(FIELDS[i].t, FIELDS[i].id)[FIELDS[i].col] ?? '')
    /** 按两边现值更新「未上云 / 未看到」，并记下是否问过用户 */
    const observe = () => st.forEach((s, i) => {
      if (local(i) === cloud(i)) { s.mine = s.theirs = false }
      if (s.both && conflicts().some(c => c.id === FIELDS[i].id)) s.asked = true
    })
    const noFalseAlarm = () => {
      for (const c of conflicts()) expect(st.some((s, i) => FIELDS[i].id === c.id && s.both), `${c.id} 没有同时改过却提示冲突：${log.join(' | ')}`).toBe(true)
    }
    const steps: Record<string, () => unknown> = {
      local: () => {
        const i = Math.floor(rand() * FIELDS.length), x = FIELDS[i], s = st[i], v = `本机${++n}`
        const val = x.f === 'notes' && x.t === 'sibling_groups' ? `<p>${v}</p>` : v
        if (x.t === 'bookmarks') ds.updateBookmark(x.id, { [x.f]: val }); else ds.updateGroup(x.id, { [x.f]: val })
        if (s.theirs) s.both = true
        s.last = val; s.mine = true
        log.push(`${x.id}.${x.f}=${v}`)
      },
      other: () => {
        const i = Math.floor(rand() * FIELDS.length), x = FIELDS[i], s = st[i], v = `他端${++n}`
        const val = x.f === 'notes' && x.t === 'sibling_groups' ? `<p>${v}</p>` : v
        other(x.id, { [x.col]: val }, Date.now() + pick([0, 0, -10 * MIN, 30_000]), x.t)
        if (s.mine) s.both = true
        s.last = val; s.theirs = true
        log.push(`cloud ${x.id}.${x.f}=${v}`)
      },
      enqueue: () => enqueueDirtyAsOps(),
      push: () => push(),
      poll: () => poll(),
      pushWhileEditing: async () => { const p = sync.syncImmediate(); steps.local(); await flush(); await p },
      failedPoll: async () => { failPulls = 4; await poll(); failPulls = 0; __resetSyncCircuit() },
      wait: () => tick(pick([1000, MIN, 10 * MIN])),
      resolve: () => { const c = conflicts()[0]; if (c) return settle(c) },
    }
    const settle = async (c: { id: string; type: string }) => {
      const keep = rand() < 0.5
      log.push(`resolve ${c.id} ${keep ? 'local' : 'cloud'}`)
      // 用户亲自选过，之后以选出的那份为准；但他端在横幅出现后又改的那一版用户没见过，可以再问一次
      const seen = conflicts().find(k => k.id === c.id)!.remote as unknown as Record<string, unknown>
      FIELDS.forEach((x, i) => {
        if (x.id !== c.id) return
        st[i].last = null; st[i].asked = false
        st[i].theirs = String(seen[x.f] ?? '') !== cloud(i)
        st[i].both = keep && st[i].theirs && String(seen[x.f] ?? '') !== local(i)
      })
      resolveConflict(c.id, keep, c.type as never)
      await flush()
    }
    const names = ['local', 'local', 'other', 'other', 'enqueue', 'push', 'push', 'poll', 'pushWhileEditing', 'failedPoll', 'wait', 'wait', 'resolve']
    for (let k = 0; k < 40; k++) {
      const name = pick(names)
      log.push(name)
      tick(1000)
      await steps[name]()
      noFalseAlarm()
      observe()
      const lost = st.findIndex(s => s.both && !s.mine && !s.theirs && !s.asked && s.last !== null)
      expect(lost, `同时改过却没有询问：${log.join(' | ')}`).toBe(-1)
      st.forEach(s => { if (s.asked && !s.mine && !s.theirs) { s.both = s.asked = false; s.last = null } })
    }
    for (let k = 0; k < 6; k++) {
      tick(MIN)
      await push(); await poll(); observe()
      while (conflicts().length) await settle(conflicts()[0])
    }
    FIELDS.forEach((x, i) => {
      const at = `${x.id}.${x.f}：${log.join(' | ')}`
      expect(local(i), at).toBe(cloud(i))
      if (st[i].last !== null) expect(cloud(i), at).toBe(st[i].last)
    })
    expect(conflicts()).toHaveLength(0)
    expect((await drainSyncOps()).length + ds._dirtyIds.size).toBe(0)
  })
})

describe('随机场景：标签、组成员、删除与恢复', () => {
  it.each(Array.from({ length: SEEDS }, (_, i) => i + FROM))('种子 %d', async (seed) => {
    const rand = rng(seed * 7919)
    const pick = <T,>(a: readonly T[]): T => a[Math.floor(rand() * a.length)]
    const log: string[] = []
    /** 标签与成员按「一项一项」核对：没有同时动过的，以最后一次为准 */
    const items = [...['a', 'b', 'c'].map(k => ({ kind: 'tag', k })), ...['y', 'z'].map(k => ({ kind: 'member', k }))]
    for (const id of ['z']) {
      write('bookmarks', id, { ...row('bookmarks', 'y'), title: id })
    }
    await pullChanges(); tick(5 * MIN)
    const st = items.map(() => ({ last: false, mine: false, theirs: false, fuzzy: false }))
    const cloudHas = (i: number) => items[i].kind === 'tag'
      ? !!(row('bookmarks', 'y').attributes as Record<string, boolean>)[items[i].k]
      : (row('sibling_groups', 'g').bookmark_ids as string[]).includes(items[i].k)
    const localHas = (i: number) => items[i].kind === 'tag'
      ? !!ds.bookmarkMap.y.attributes[items[i].k] : ds.groupMap.g.bookmarkIds.includes(items[i].k)
    /** 改过去又改回来时两边看着一样，但修改还没上云，仍算「本机动过」 */
    const observe = async () => {
      const queued = (await drainSyncOps()).map(o => o.itemId)
      st.forEach((s, i) => {
        const id = items[i].kind === 'tag' ? 'y' : 'g'
        if (localHas(i) !== cloudHas(i)) return
        s.theirs = false
        if (!ds._dirtyIds.has(id) && !queued.includes(id)) s.mine = false
      })
    }
    const steps: Record<string, () => unknown> = {
      local: () => {
        const i = Math.floor(rand() * items.length), { kind, k } = items[i], on = !localHas(i)
        if (kind === 'tag') ds.updateBookmark('y', { attributes: { ...ds.bookmarkMap.y.attributes, [k]: on } })
        else {
          const ids = ds.groupMap.g.bookmarkIds
          ds.updateGroup('g', { bookmarkIds: on ? [...ids, k] : ids.filter(x => x !== k) })
        }
        Object.assign(st[i], { last: on, mine: true, fuzzy: st[i].fuzzy || st[i].theirs })
        log.push(`${k}=${on}`)
      },
      other: () => {
        const i = Math.floor(rand() * items.length), { kind, k } = items[i], on = !cloudHas(i)
        const at = Date.now() + pick([0, -10 * MIN, 30_000])
        if (kind === 'tag') other('y', { attributes: { ...row('bookmarks', 'y').attributes as object, [k]: on } }, at)
        else {
          const ids = row('sibling_groups', 'g').bookmark_ids as string[]
          other('g', { bookmark_ids: on ? [...ids, k] : ids.filter(x => x !== k) }, at, 'sibling_groups')
        }
        Object.assign(st[i], { last: on, theirs: true, fuzzy: st[i].fuzzy || st[i].mine })
        log.push(`cloud ${k}=${on}`)
      },
      localDelete: () => { if (ds.bookmarkMap.x.deletedAt) ds.restoreBookmark('x'); else ds.deleteBookmark('x') },
      otherDelete: () => other('x', { deleted_at: row('bookmarks', 'x').deleted_at ? null : stamp() }),
      localEdit: () => ds.updateBookmark('x', { notes: `n${rand()}` }),
      enqueue: () => enqueueDirtyAsOps(), push: () => push(), poll: () => poll(),
      wait: () => tick(pick([1000, MIN, 10 * MIN])),
      resolve: async () => { const c = conflicts()[0]; if (c) { resolveConflict(c.id, rand() < 0.5, c.type); await flush() } },
    }
    const names = ['local', 'local', 'local', 'other', 'other', 'localDelete', 'otherDelete', 'localEdit', 'enqueue', 'push', 'push', 'poll', 'poll', 'wait', 'resolve']
    for (let k = 0; k < 40; k++) {
      const name = pick(names); log.push(name); tick(1000); await steps[name](); await observe()
    }
    for (let k = 0; k < 6; k++) {
      tick(MIN); await push(); await poll(); await observe()
      while (conflicts().length) { const c = conflicts()[0]; resolveConflict(c.id, rand() < 0.5, c.type); await flush() }
    }
    items.forEach((it, i) => {
      const at = `${it.kind} ${it.k}：${log.join(' | ')}`
      expect(localHas(i), '两边不一致 ' + at).toBe(cloudHas(i))
      if (!st[i].fuzzy) expect(cloudHas(i), at).toBe(st[i].last)
    })
    expect(!!ds.bookmarkMap.x.deletedAt, log.join(' | ')).toBe(!!row('bookmarks', 'x').deleted_at)
    expect(ds.bookmarkMap.x.notes, log.join(' | ')).toBe(row('bookmarks', 'x').notes)
    // 模拟的他端删书签时没有顺手改组名单，已删的不计
    const alive = (ids: unknown) => (ids as string[]).filter(id => !ds.bookmarkMap[id]?.deletedAt)
    expect(alive(ds.groupMap.g.bookmarkIds), log.join(' | ')).toEqual(alive(row('sibling_groups', 'g').bookmark_ids))
    expect((await drainSyncOps()).length + ds._dirtyIds.size, log.join(' | ')).toBe(0)
  })
})
