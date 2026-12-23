import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { isReactive } from 'vue'
import { createPinia, getActivePinia, setActivePinia } from 'pinia'
import { useAppStore } from '../../stores/app.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'
import { K_SYNC_DIRTY, restoreDirty, dirtyRevision } from '../../stores/dirtyPersist.js'
import * as storage from '../../stores/storage.js'
import { acknowledgeDirty, loadFromIDB } from '../../stores/persist.js'
import { enqueueDirtyAsOps } from '../../composables/domain/syncPush.js'
import { _mergeBookmarks } from '../../composables/domain/useDataIO.js'
import { saveCandidates, candidateToBookmark } from '../../lib/ai/candidateSave.js'

const sample = (id: string) => ({ title: id, notes: '', url: 'https://sample.test/' + id, tags: ['Sample'] })
function row(id: string, parentId: string | null = null) {
  return { ...candidateToBookmark(useDataStore(), sample(id)), id, parentId }
}

beforeEach(async () => {
  setActivePinia(createPinia())
  localStorage.clear()
  await storage.clearAllSyncOps()
  await storage.idbSet('linkvault_v2', null)
})
afterEach(() => { vi.restoreAllMocks() })

async function restored() {
  const data = await loadFromIDB('main')
  expect(data).toBeTruthy()
  const active = getActivePinia()
  const ds = useDataStore(createPinia())
  setActivePinia(active)
  restoreDirty(ds, data!)
  return ds
}

it('localStorage 配额耗尽时仍恢复新增、删除及字段变更，入队后不重复恢复', async () => {
  const ds = useDataStore()
  ds.addBookmark(row('new'))
  ds._deletedIds.set('removed', 'bookmarks')
  ds._changedFields.set('new', new Set(['title']))
  const spy = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('quota') })
  expect(await useAppStore().save(true)).toBe(true)
  spy.mockRestore()
  expect(localStorage.getItem(K_SYNC_DIRTY)).toBeNull()
  const next = await restored()
  expect(next._dirtyIds.has('new')).toBe(true)
  expect(next._newIds.has('new')).toBe(true)
  expect(next._deletedIds.get('removed')).toBe('bookmarks')
  expect(next._changedFields.get('new')?.has('title')).toBe(true)
  Object.assign(useAuthStore(), { user: { id: 'test' } })
  await enqueueDirtyAsOps()
  expect(await storage.syncOpsCount()).toBe(2)
  const clean = await restored()
  expect(clean._dirtyIds.size + clean._deletedIds.size).toBe(0)
})

it('落盘失败保留旧快照及标记，迟到确认不能清理新一代', async () => {
  const ds = useDataStore()
  ds.addBookmark(row('a'))
  expect(await useAppStore().save(true)).toBe(true)
  const revision = dirtyRevision(ds)!
  expect(revision).toBeTruthy()
  const old = localStorage.getItem(K_SYNC_DIRTY)
  ds.addBookmark(row('b'))
  vi.spyOn(storage, 'idbSet').mockResolvedValueOnce(false)
  expect(await useAppStore().save(true)).toBe(false)
  expect(localStorage.getItem(K_SYNC_DIRTY)).toBe(old)
  expect((await restored())._newIds.has('b')).toBe(false)
  expect(await useAppStore().save(true)).toBe(true)
  await acknowledgeDirty(revision)
  expect((await restored())._newIds.has('b')).toBe(true)
})

it('批量追加后旧记录仍响应，嵌套编辑可落盘且不污染已入队的副本', async () => {
  const ds = useDataStore()
  ds.addBookmark(row('old'))
  const first = ds.bookmarkMap.old
  ds.appendBookmarks([row('new')])
  expect(isReactive(ds.bookmarks[0])).toBe(true)
  expect(ds.bookmarks[0]).toBe(first)
  first.attributes.flag = true
  expect(await useAppStore().save()).toBe(true)
  Object.assign(useAuthStore(), { user: { id: 'test' } })
  await enqueueDirtyAsOps()
  first.attributes.flag = false
  expect(await useAppStore().save()).toBe(true)
  expect((await loadFromIDB('main'))?.bookmarks[0].attributes.flag).toBe(false)
  const queued = (await storage.drainSyncOps()).find(op => op.itemId === 'old')
  expect(queued?.data?.attributes).toMatchObject({ flag: true })
})

it('旧格式无快照元数据时仍读取旧标记', () => {
  localStorage.setItem(K_SYNC_DIRTY, JSON.stringify({ dirty: ['legacy'] }))
  restoreDirty(useDataStore(), {})
  expect(useDataStore()._dirtyIds.has('legacy')).toBe(true)
})

it('主页写盘失败不切换空间', async () => {
  const ds = useDataStore()
  ds.addBookmark(row('a'))
  vi.spyOn(storage, 'idbSet').mockResolvedValueOnce(false)
  await ds.switchSpace('vault')
  expect(useUIStore().curSpace).toBe('main')
  expect(ds.bookmarkMap.a.title).toBe('a')
})

it('批内重复 ID 全部拒绝，只读候选不留标签', () => {
  const ds = useDataStore()
  expect(ds.appendBookmarks([row('a'), row('a')])).toBe(false)
  Object.assign(useUIStore(), { shareMode: true })
  expect(saveCandidates(ds, [sample('a'), sample('b')])).toEqual([])
  expect(ds.customAttributes).toHaveLength(0)
  expect(ds.bookmarks).toHaveLength(0)
  expect(ds._dirtyIds.size).toBe(0)
})

it('批量候选排序连续，标签复用，书签只提交一次', () => {
  const ds = useDataStore()
  const append = vi.spyOn(ds, 'appendBookmarks')
  const saved = saveCandidates(ds, [sample('a'), sample('b')])
  expect(append).toHaveBeenCalledOnce()
  expect(saved.map(b => b.order)).toEqual([0, 1])
  expect(ds.customAttributes).toHaveLength(1)
  for (const b of saved) {
    expect(ds.bookmarkMap[b.id].attributes[ds.customAttributes[0].id]).toBe(true)
    expect(ds._newIds.has(b.id)).toBe(true)
  }
})

it('子项先导入，父项按 URL 合并，已有同 ID 书签不被移动', () => {
  const ds = useDataStore()
  ds.addBookmark(row('existing'))
  ds.addBookmark(row('local'))
  _mergeBookmarks(ds, [row('child', 'alias'), { ...row('alias'), url: sample('existing').url }, row('local', 'alias')])
  expect(ds.bookmarkMap.child.parentId).toBe('existing')
  expect(ds._childrenIdx.existing).toContain('child')
  expect(ds.bookmarkMap.local.parentId).toBeNull()
})
