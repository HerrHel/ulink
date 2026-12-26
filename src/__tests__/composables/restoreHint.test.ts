/**
 * 回收站整体恢复：删除时记在行上的「原来挂在哪」，换一台设备（没有本机记录）也能放回
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('../../lib/toast.js', () => ({ toast: vi.fn(), toastWithAction: vi.fn(), showConfirm: vi.fn(async () => true) }))

import { useDataStore } from '../../stores/data.js'
import { toRemoteRow, fromRemoteBookmark, fromRemoteCategory } from '../../composables/domain/useSyncMapping.js'

const bm = (id: string, over: object = {}) => ({
  id, title: id, url: `https://${id}.example/`, username: '', password: '', notes: '', icon: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false,
  createdAt: 1, updatedAt: 1, ...over,
}) as never

describe('回收站整体恢复', () => {
  let ds: ReturnType<typeof useDataStore>
  beforeEach(() => {
    localStorage.clear()
    ds = useDataStore()
    ds.addCategory({ id: 'c1', name: '工作', icon: 'star', color: '', order: 1 } as never)
    ds.addCategory({ id: 'c2', name: '别处', icon: 'star', color: '', order: 2 } as never)
    ds.addBookmark(bm('p', { categoryId: 'c1' }))
    ds.addBookmark(bm('k', { categoryId: 'c1', parentId: 'p' }))
    ds.addGroup({ id: 'g1', name: '组', categoryId: 'c1', icon: '', order: 0, isExpanded: false, attributes: {}, bookmarkIds: ['p', 'k'], notes: '', updatedAt: 1, useCount: 0 } as never)
  })

  /** 别的设备：只有同步下来的行，没有本机记录 */
  const asOtherDevice = () => {
    ds.bookmarks = ds.bookmarks.map(b => fromRemoteBookmark(toRemoteRow('bookmark', { ...b }, false))!)
    ds.categories = ds.categories.map(c => c.id === 'c1' ? fromRemoteCategory(toRemoteRow('category', { ...c }, false))! : c)
    ds._deletedGroupMemberships = new Map()
    ds._syncMaps()
  }

  it('恢复分类：书签和组回到分类里，之后挪走的不动', () => {
    ds.deleteCategory('c1')
    ds.updateBookmark('k', { categoryId: 'c2' })
    asOtherDevice()
    ds.restoreCategory('c1')
    expect(ds.bookmarkMap.p.categoryId).toBe('c1')
    expect(ds.groupMap.g1.categoryId).toBe('c1')
    expect(ds.bookmarkMap.k.categoryId).toBe('c2')
    expect(ds.categoryMap.c1.restoreHint).toEqual({})
    expect(ds._changedFields.get('p')?.has('categoryId')).toBe(true)
  })

  it('换设备恢复书签：回到原来的组', () => {
    ds.deleteBookmark('p')
    asOtherDevice()
    ds.restoreBookmark('p')
    expect(ds.groupMap.g1.bookmarkIds).toContain('p')
    expect(ds.bookmarkMap.p.restoreHint).toEqual({})
  })

  it('先恢复子书签，父书签恢复时挂回去', () => {
    ds.deleteBookmark('p')
    ds.deleteBookmark('k')
    ds.restoreBookmark('k')
    expect(ds.bookmarkMap.k.parentId).toBeNull()
    asOtherDevice()
    ds.restoreBookmark('p')
    expect(ds.bookmarkMap.k.parentId).toBe('p')
    expect(ds.bookmarkMap.k.restoreHint?.parent).toBeUndefined()
  })
})
