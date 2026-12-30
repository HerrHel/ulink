/**
 * planImport 只算不改本机数据；写入由 applyImport 完成。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('../../lib/toast.js', () => ({ toast: vi.fn(), toastWithUndo: vi.fn(), showConfirm: vi.fn(async () => true) }))

import { useDataStore } from '../../stores/data.js'
import { planImport } from '../../composables/domain/importPlan.js'
import { applyImport } from '../../composables/domain/useDataIO.js'

const bm = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `t-${id}`, url: `https://${id}.example`, username: '', password: '', notes: '', icon: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {},
  isExpanded: false, createdAt: 1000, updatedAt: 1000, ...extra,
}) as any

beforeEach(() => { setActivePinia(createPinia()) })

describe('planImport', () => {
  it('同站多账号只命中首个符合账号及密码要求的记录，批内也能去重', () => {
    const url = 'https://login.example'
    const local = [bm('a', { url, username: 'A' }), bm('b', { url, username: 'B', password: 'test' })]
    const items = Array.from({ length: 500 }, (_, i) => bm('item' + i, { url, username: 'user' + i }))
    const plan = planImport({
      categories: [], customAttributes: [], siblingGroups: [],
      bookmarks: [...items, bm('plain', { url }), bm('secret', { url, password: 'test' }),
        bm('add', { url, username: 'A', password: 'test' }), bm('again', { url, username: 'A', password: 'test' }),
        bm('last', { url, username: 'user499' })],
    } as any, { categories: [], bookmarks: local, customAttributes: [], siblingGroups: [], nextOrder: 0 })
    expect(plan.bookmarks.add).toHaveLength(501)
    expect(plan.bookmarks.duplicate.map(x => x.localId)).toEqual(['a', 'b', 'add', 'item499'])
  })

  it('分出新增 / 同 ID / 同网址，不改本机数据；applyImport 按计划写入', () => {
    const ds = useDataStore()
    ds.categories = [{ id: 'uncategorized', name: '未分类', icon: 'bookmark', color: '', order: 1 }] as any
    ds.bookmarks = [bm('here'), bm('other', { url: 'https://same.example' })]
    ds.siblingGroups = []; ds.customAttributes = []
    ds._syncMaps()
    const before = JSON.stringify(ds._dataSnapshot())

    const plan = planImport({
      categories: [], customAttributes: [], siblingGroups: [],
      bookmarks: [bm('child', { parentId: 'parent' }), bm('parent'), bm('here'), bm('dup', { url: 'https://same.example' })],
    } as any, {
      categories: ds.categories, bookmarks: ds.bookmarks, customAttributes: [], siblingGroups: [],
      nextOrder: ds.nextBookmarkOrder(),
    })

    expect(JSON.stringify(ds._dataSnapshot())).toBe(before)
    expect(plan.bookmarks.add.map(b => [b.id, b.parentId])).toEqual([['child', 'parent'], ['parent', null]])
    expect(plan.bookmarks.existing.map(b => b.id)).toEqual(['here'])
    expect(plan.bookmarks.duplicate.map(d => [d.item.id, d.localId])).toEqual([['dup', 'other']])

    expect(applyImport(ds, plan).bms.imported).toBe(2)
    expect(ds._childrenIdx.parent).toEqual(['child'])
  })
})
