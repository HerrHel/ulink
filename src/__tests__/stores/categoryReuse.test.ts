import { it, expect } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import type { Bookmark, SiblingGroup } from '../../types.js'

it('分类切换复用分组，排序不改原序，移动、删除、恢复及换库立即生效', () => {
  setActivePinia(createPinia())
  const ds = useDataStore(), ui = useUIStore()
  const item = (id: string, categoryId: string, order: number) =>
    ({ id, categoryId, order, title: id, url: 'https://example.org/' + id, attributes: {}, useCount: 0 } as Bookmark)
  ds.bookmarks = [item('a','one',2), item('b','two',1), item('c','one',0), item('d','',3)]
  ds.siblingGroups = [{ id: 'g', name: 'g', categoryId: 'two', order: 1 } as SiblingGroup]
  ui.sortMode = 'order'
  ui.sortDir = 'asc'
  const ids = () => ds.filteredBookmarks.map(b => b.id)
  const buckets = ds.bookmarksByCategory
  ui.curCat = 'one'
  expect(ids()).toEqual(['c','a'])
  expect(buckets.get('one')?.map(b => b.id)).toEqual(['a','c'])
  const list = ds.filteredBookmarks
  ds.bookmarks[0].useCount++
  expect(ds.filteredBookmarks).toBe(list)
  ui.curCat = 'two'
  expect(ids()).toEqual(['b'])
  expect(ds.bookmarksByCategory).toBe(buckets)
  expect(ds.filteredGroups).toHaveLength(1)
  ds.bookmarks[0].categoryId = 'two'
  ds.siblingGroups[0].deletedAt = 123
  expect(ids()).toEqual(['b','a'])
  expect(ds.filteredGroups).toHaveLength(0)
  ds.bookmarks[1].deletedAt = 123
  expect(ids()).toEqual(['a'])
  delete ds.bookmarks[1].deletedAt
  expect(ids()).toEqual(['b','a'])
  ui.curCat = CAT_UNCATEGORIZED
  expect(ids()).toEqual(['d'])
  ui.curCat = CAT_ALL
  expect(ids()).toEqual(['c','b','a','d'])
  ds.bookmarks = [item('e','one',1)]
  ui.curCat = 'one'
  expect(ids()).toEqual(['e'])
})
