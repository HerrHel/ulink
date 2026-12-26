/**
 * 备份恢复审查（2026-12-26）· 回收站、历史版本、重置的问题复现
 *
 * 断言的是**现状**：用例通过 = 描述的行为存在。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

const undo = vi.hoisted(() => ({ fn: null as null | (() => void) }))
vi.mock('../../lib/toast.js', () => ({
  toast: vi.fn(),
  toastWithUndo: vi.fn((_m: string, fn: () => void) => { undo.fn = fn }),
  showConfirm: vi.fn(async () => true),
}))

import { useDataStore } from '../../stores/data.js'
import { resetToDefaults } from '../../composables/domain/useDataIO.js'
import { __testStorage, enqueueSyncOps, drainSyncOps } from '../../stores/storage.js'
import { permanentDeleteItems, restoreItems } from '../../components/modals/trashOps.js'

const bm = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `t-${id}`, url: `https://${id}.example`, username: '', password: '', notes: '', icon: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {},
  isExpanded: false, createdAt: 1000, updatedAt: 1000, ...extra,
}) as any
const grp = (id: string, ids: string[], extra: Record<string, unknown> = {}) => ({
  id, name: `g-${id}`, categoryId: 'uncategorized', icon: '', order: 0, isExpanded: false,
  attributes: {}, bookmarkIds: ids, notes: '', useCount: 0, updatedAt: 1000, ...extra,
}) as any

beforeEach(async () => {
  setActivePinia(createPinia())
  undo.fn = null
  await __testStorage.clearAll()
  const ds = useDataStore()
  ds.categories = [
    { id: 'all', name: '全部', icon: 'grid', color: '', order: 0 },
    { id: 'uncategorized', name: '未分类', icon: 'bookmark', color: '', order: 1 },
    { id: 'c1', name: '工作', icon: 'star', color: '', order: 2 },
  ] as any
  ds.bookmarks = []; ds.siblingGroups = []; ds.customAttributes = []
  ds._syncMaps()
})

describe('回收站恢复', () => {
  it('删分类再从回收站恢复：分类回来了，里面的书签和组仍在未分类', () => {
    const ds = useDataStore()
    ds.appendBookmarks([bm('b1', { categoryId: 'c1' })])
    ds.addGroup(grp('g1', ['b1'], { categoryId: 'c1' }))
    ds.deleteCategory('c1')
    ds.restoreCategory('c1')
    expect(ds.categoryMap.c1.deletedAt).toBeUndefined()
    expect(ds.bookmarkMap.b1.categoryId).toBe('uncategorized')
    expect(ds.groupMap.g1.categoryId).toBe('uncategorized')
  })

  it('删书签再恢复：组成员回来（本机）', () => {
    const ds = useDataStore()
    ds.appendBookmarks([bm('b1'), bm('b2')])
    ds.addGroup(grp('g1', ['b1', 'b2']))
    ds.deleteBookmark('b1'); ds.restoreBookmark('b1')
    expect(ds.groupMap.g1.bookmarkIds.sort()).toEqual(['b1', 'b2'])
  })

  it('在另一台设备恢复（组关系只记在删除那台的 localStorage）：成员回不来', () => {
    const ds = useDataStore()
    ds.appendBookmarks([bm('b1')])
    ds.addGroup(grp('g1', ['b1']))
    ds.deleteBookmark('b1')
    ds._deletedGroupMemberships.clear() // 另一台设备没有这份记录
    ds.restoreBookmark('b1')
    expect(ds.groupMap.g1.bookmarkIds).toEqual([])
  })

  it('父子一起删，只先恢复子书签：层级永久丢失；一起恢复则保留', () => {
    const ds = useDataStore()
    ds.appendBookmarks([bm('p'), bm('c', { parentId: 'p' }), bm('p2'), bm('c2', { parentId: 'p2' })])
    for (const id of ['c', 'p', 'c2', 'p2']) ds.deleteBookmark(id)
    ds.restoreBookmark('c'); ds.restoreBookmark('p')
    expect(ds.bookmarkMap.c.parentId).toBeNull()
    restoreItems(ds, [{ type: 'bookmark', id: 'c2' }, { type: 'bookmark', id: 'p2' }])
    expect(ds.bookmarkMap.c2.parentId).toBe('p2')
  })

  it('删标签再恢复：书签上的标记回来', () => {
    const ds = useDataStore()
    ds.addAttribute({ id: 'a1', name: '标签', type: 'boolean' } as any)
    ds.appendBookmarks([bm('b1', { attributes: { a1: true } })])
    ds.deleteAttribute('a1'); ds.restoreAttribute('a1')
    expect(ds.bookmarkMap.b1.attributes.a1).toBe(true)
  })

  it('彻底删除后本机没有任何可找回的副本（含本机历史版本）', () => {
    const ds = useDataStore()
    ds.appendBookmarks([bm('b1')])
    localStorage.setItem('lv_hist:b1', JSON.stringify([{ id: 1, data: bm('b1'), created_at: 'x' }]))
    ds.deleteBookmark('b1')
    permanentDeleteItems(ds, [{ type: 'bookmark', id: 'b1' }])
    expect(ds.bookmarkMap.b1).toBeUndefined()
    expect(localStorage.getItem('lv_hist:b1')).toBeNull()
  })
})

describe('10. 重置为默认（resetToDefaults，当前界面没有入口）', () => {
  it('清掉待上传队列；撤销只还原内存数组，队列与待同步标记回不来', async () => {
    const ds = useDataStore()
    ds.appendBookmarks([bm('unsynced')])
    await enqueueSyncOps([{ action: 'upsert', table: 'bookmarks', itemId: 'unsynced', data: { id: 'unsynced' }, ts: 1 }])
    await resetToDefaults()
    expect(await drainSyncOps()).toHaveLength(0)
    undo.fn!()
    expect(ds.bookmarkMap.unsynced).toBeDefined()
    expect(await drainSyncOps()).toHaveLength(0)
    expect(ds._dirtyIds.has('unsynced')).toBe(false)
    expect(ds._newIds.has('unsynced')).toBe(false)
  })
})
