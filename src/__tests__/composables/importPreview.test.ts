/**
 * 导入预览：确认前不改数据、回收站条目默认不恢复、确认时数据变了要重新确认
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.unmock('../../stores/importPreview.js')
vi.mock('../../lib/toast.js', () => ({ toast: vi.fn(), toastWithAction: vi.fn(), toastWithUndo: vi.fn(), showConfirm: vi.fn() }))
vi.mock('../../stores/app.js', () => ({ saveAppData: vi.fn(), debouncedSaveAppData: vi.fn() }))
vi.mock('../../lib/search.js', () => ({ clearSearchCache: vi.fn() }))

import { previewAndImport } from '../../composables/domain/useDataIO.js'
import { previewRequest } from '../../stores/importPreview.js'
import { useDataStore } from '../../stores/data.js'
import type { AppData } from '../../types.js'

const bm = (id: string, over: object = {}) => ({
  id, title: id, url: `https://${id}.example/`, username: '', password: '', notes: '', icon: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false,
  createdAt: 1, updatedAt: 1, ...over,
})

function start(data: object) {
  return previewAndImport({ title: 'a.json', source: '备份', build: () => structuredClone(data) as Partial<AppData> })
}
const asked = async () => { await vi.waitFor(() => expect(previewRequest.value).toBeTruthy()); return previewRequest.value! }
function answer(restoreAll = false) {
  const req = previewRequest.value!
  const view = req.describe('folders')
  req.resolve({ folderMode: 'folders', signature: view.signature, restore: restoreAll ? view.restorable.map(r => ({ table: r.table, id: r.id })) : [] })
}

describe('导入预览', () => {
  let ds: ReturnType<typeof useDataStore>
  beforeEach(() => {
    previewRequest.value?.resolve(null)
    ds = useDataStore()
    ds.addBookmark(bm('kept') as never)
    ds.addBookmark(bm('gone') as never)
    ds.deleteBookmark('gone')
  })

  it('清单分类正确，取消后什么都不改', async () => {
    const run = start({ bookmarks: [bm('new'), bm('kept', { title: '改过' }), bm('gone'), bm('x', { url: 'https://kept.example/' })] })
    const view = (await asked()).describe('folders')
    expect(view.add.bookmarks).toBe(1)
    expect(view.restorable.map(r => r.id)).toEqual(['gone'])
    expect([view.existing.length, view.differing, view.duplicate.length]).toEqual([1, 1, 1])
    const before = JSON.stringify(ds.bookmarks)
    previewRequest.value!.resolve(null)
    await run
    expect(JSON.stringify(ds.bookmarks)).toBe(before)
  })

  it('默认不恢复回收站里的同一条；勾了才恢复', async () => {
    let run = start({ bookmarks: [bm('gone'), bm('new')] })
    await asked(); answer(); await run
    expect(ds.bookmarkMap.gone.deletedAt).toBeTruthy()
    expect(ds.bookmarkMap.new).toBeTruthy()

    run = start({ bookmarks: [bm('gone')] })
    await asked(); answer(true); await run
    expect(ds.bookmarkMap.gone.deletedAt).toBeFalsy()
  })

  it('看预览时数据变了：不导入，给新清单重新确认', async () => {
    const run = start({ bookmarks: [bm('new'), bm('other')] })
    const first = await asked()
    const signature = first.describe('folders').signature
    ds.addBookmark(bm('other') as never)
    first.resolve({ folderMode: 'folders', restore: [], signature })
    await vi.waitFor(() => expect(previewRequest.value?.changed).toBe(true))
    expect(ds.bookmarkMap.new).toBeUndefined()
    answer(); await run
    expect(ds.bookmarkMap.new).toBeTruthy()
  })
})
