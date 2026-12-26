/**
 * twoDevices — 单测里的两台真实设备：各跑一整份应用模块、各有自己的 Pinia / localStorage / IndexedDB，
 * 只共用一个内存云端。同一时刻只有一台在运行，切换时暂停另一台的定时器。
 */
import { vi } from 'vitest'
import Dexie from 'dexie'
import { IDBFactory } from 'fake-indexeddb'
import { createPinia, setActivePinia } from 'pinia'
import type { Bookmark, SiblingGroup } from '../../types.js'
import type { SyncRemotePort } from '../../composables/domain/syncRemotePort.js'

type Row = Record<string, unknown> & { id: string }
type Table = 'bookmarks' | 'sibling_groups' | 'categories' | 'custom_attributes'
export const USER = 'u-two'

export function createCloud() {
  const tables = Object.fromEntries(['bookmarks', 'sibling_groups', 'categories', 'custom_attributes'].map(t => [t, new Map<string, Row>()])) as Record<Table, Map<string, Row>>
  const write = (t: string, id: string, patch: Record<string, unknown>) =>
    tables[t as Table].set(id, { ...tables[t as Table].get(id), ...structuredClone(patch), id, updated_at: new Date(Date.now()).toISOString() })
  const since = (t: string, at: number) => structuredClone([...tables[t as Table].values()].filter(r => Date.parse(String(r.updated_at)) > at))
  /** 与线上触发器一致：彻底删除过的不能再写回；还原的时间必须晚于那次删除 */
  const purged = new Set<string>()
  /** 查询「彻底删除登记」失败 */
  const offline = { value: false }
  const blocked = (t: string, id: string, x: Record<string, unknown>) => {
    const old = tables[t as Table].get(id)
    return purged.has(`${t}:${id}`) || (!!old?.deleted_at && 'deleted_at' in x && !x.deleted_at && Number(x.updated_at_num ?? 0) <= Number(old.updated_at_num ?? 0))
  }
  const port: SyncRemotePort = {
    async upsert(t, r) {
      const rows = (Array.isArray(r) ? r : [r]) as Row[]
      for (const x of rows) if (!blocked(t, x.id, x)) write(t, x.id, x)
      return { data: null, error: null, count: rows.length }
    },
    async update(t, id, _u, patch) {
      if (!tables[t as Table].has(id)) return { data: null, error: null, count: 0 }
      if (!blocked(t, id, patch)) write(t, id, patch)
      return { data: null, error: null, count: 1 }
    },
    async delete(t, id) { if (tables[t as Table].delete(id)) purged.add(`${t}:${id}`); return { data: null, error: null } },
    async selectSince(t, _u, at) { return { data: since(t, at), error: null } },
    async selectSoftDeleted(t, _u, at) { return { data: since(t, at).filter(r => r.deleted_at) as never, error: null } },
    async selectAllIds(t) { return { data: [...tables[t as Table].keys()].map(id => ({ id })), error: null } },
    async selectGraveyardIds() { if (offline.value) return { data: null, error: { message: 'offline' } }; return { data: [...purged].map(k => ({ table_name: k.split(':')[0], item_id: k.slice(k.indexOf(':') + 1) })), error: null } },
  }
  return { tables, port, offline }
}
export type Cloud = ReturnType<typeof createCloud>

const dumpStorage = () => Object.fromEntries(Array.from({ length: localStorage.length }, (_, i) => localStorage.key(i)!).map(k => [k, localStorage.getItem(k) ?? '']))

async function loadModules() {
  vi.resetModules()
  const [data, syncStore, auth, storage, push, pull, portMod, cloudSync, conflict, merger, clustering, combined] = await Promise.all([
    import('../../stores/data.js'), import('../../stores/sync.js'), import('../../stores/auth.js'), import('../../stores/storage.js'),
    import('../../composables/domain/syncPush.js'), import('../../composables/domain/syncPull.js'),
    import('../../composables/domain/syncRemotePort.js'), import('../../composables/domain/useCloudSync.js'),
    import('../../composables/domain/useSyncConflict.js'),
    import('../../lib/ai/mergeBookmarks.js'), import('../../lib/ai/localClustering.js'),
    import('../../composables/useCombinedList.js'),
  ])
  return { data, syncStore, auth, storage, push, pull, portMod, cloudSync, conflict, merger, clustering, combined }
}

export class Device {
  static current: Device | null = null
  private saved: Record<string, string> = { lv_locale: 'zh-CN' }
  private pinia = createPinia()
  private constructor(readonly name: string, private m: Awaited<ReturnType<typeof loadModules>>) {}

  static async create(name: string, cloud: Cloud): Promise<Device> {
    Device.current?.pause()
    localStorage.clear()
    localStorage.setItem('lv_locale', 'zh-CN')
    // 每台设备一个独立的 IndexedDB；库实例在模块加载时创建，所以先换再加载
    Dexie.dependencies.indexedDB = new IDBFactory()
    const d = new Device(name, await loadModules())
    setActivePinia(d.pinia)
    Device.current = d
    ;(d.m.auth.useAuthStore() as unknown as { user: unknown }).user = { id: USER, email: 's@example.com' }
    d.m.portMod.setSyncRemotePort(cloud.port)
    d.ds.bookmarks = []; d.ds.siblingGroups = []; d.ds.categories = []; d.ds.customAttributes = []
    d.ds._syncMaps()
    await d.sync()
    return d
  }

  private pause() { this.saved = dumpStorage(); vi.clearAllTimers() }
  /** 切到这台设备 */
  on(): this {
    if (Device.current !== this) {
      Device.current?.pause()
      localStorage.clear()
      for (const [k, v] of Object.entries(this.saved)) localStorage.setItem(k, v)
      setActivePinia(this.pinia)
      Device.current = this
    }
    return this
  }
  get ds() { return this.on().m.data.useDataStore() }
  get conflicts() { return this.on().m.syncStore.useSyncStore().conflicts }
  bm(id: string): Bookmark { return this.ds.bookmarkMap[id] }
  group(id: string): SiblingGroup { return this.ds.groupMap[id] }
  alive(): string[] { return this.ds.bookmarks.filter(b => !b.deletedAt).map(b => b.id).sort() }
  /** 首页列表里直接看得到的书签 */
  listed(): string[] { const { ds } = this; ds._bumpSearchVersion?.(); return this.m.combined.useCombinedList().combinedList.value.map(c => c.data.id) }

  /** 定时同步的一轮：先拉后推 */
  async sync(): Promise<void> {
    this.on()
    vi.setSystemTime(Date.now() + 1000)
    await this.m.push.enqueueDirtyAsOps()
    if (await this.m.pull.pullChanges()) await this.m.push.pushFromQueue()
  }
  /** 设置里的「重建同步」：核对云端全部条目，会清掉别处彻底删除过的 */
  async resync(): Promise<void> {
    this.on()
    const p = this.m.cloudSync.useCloudSync().resyncAllToCloud()
    for (let i = 0; i < 60; i++) await vi.advanceTimersByTimeAsync(20)
    await p
  }
  async pending(): Promise<number> { const { ds } = this; return (await this.m.storage.drainSyncOps()).length + ds._dirtyIds.size }
  /** 把 dups 依次并入 keep，返回撤回函数 */
  merge(keep: string, ...dups: string[]) {
    const { ds } = this
    const merger = this.m.merger.createBookmarkMerger(ds)
    for (const id of dups) if (!merger.merge(this.bm(keep), this.bm(id))) throw new Error(`${this.name} 没能把 ${id} 并入 ${keep}`)
    return () => { this.on(); return merger.revert() }
  }
  duplicates() { return this.m.clustering.findDuplicateCandidates(this.ds.bookmarks) }
  resolve(id: string, keepLocal: boolean) {
    const c = this.conflicts.find(x => x.id === id)!
    this.m.conflict.resolveConflict(id, keepLocal, c.type as never)
  }
}

/** 两台轮流同步到稳定 */
export async function settle(...ds: Device[]): Promise<void> {
  for (let i = 0; i < 4; i++) for (const d of ds) { vi.setSystemTime(Date.now() + 30_000); await d.sync() }
}
