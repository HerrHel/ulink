/**
 * 整批撤销：新增的彻底删除、恢复的放回回收站、改过或还在用的保留；保存失败整批退回
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const h = vi.hoisted(() => ({ toasts: [] as string[], save: vi.fn(async () => true), confirm: vi.fn(async () => true), restore: false }))
vi.mock('../../lib/toast.js', () => ({
  toast: (m: string) => { h.toasts.push(m) }, toastWithAction: (m: string) => { h.toasts.push(m) },
  toastWithUndo: vi.fn(), showConfirm: h.confirm,
}))
vi.mock('../../stores/app.js', () => ({ saveAppData: h.save, debouncedSaveAppData: vi.fn() }))
vi.mock('../../lib/search.js', () => ({ clearSearchCache: vi.fn() }))
vi.mock('../../stores/importPreview.js', () => ({
  askImportPreview: async (req: { describe: (m: string) => { signature: string; restorable: unknown[] } }) => {
    const view = req.describe('folders')
    return { folderMode: 'folders', signature: view.signature, restore: h.restore ? view.restorable : [] }
  },
}))

import { previewAndImport } from '../../composables/domain/useDataIO.js'
import { undoLastImport, readUndo } from '../../composables/domain/importUndo.js'
import { useDataStore } from '../../stores/data.js'
import { readPurged } from '../../lib/purgedIds.js'
import type { AppData } from '../../types.js'

const bm = (id: string, over: object = {}) => ({
  id, title: id, url: `https://${id}.example/`, username: '', password: '', notes: '', icon: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false,
  createdAt: 1, updatedAt: 1, ...over,
})
const cat = (id: string) => ({ id, name: id, icon: 'star', color: '', order: 1 })
const run = (data: object) => previewAndImport({ title: 'a.json', source: '备份', build: () => structuredClone(data) as Partial<AppData> })

describe('整批撤销导入', () => {
  let ds: ReturnType<typeof useDataStore>
  beforeEach(() => {
    h.toasts.length = 0
    h.restore = false
    h.save.mockReset()
    h.save.mockResolvedValue(true)
    ds = useDataStore()
    ds.addBookmark(bm('mine') as never)
    ds.addBookmark(bm('gone') as never)
    ds.deleteBookmark('gone')
  })

  const ids = () => ds.bookmarks.map(b => b.id).sort()

  it('新增项彻底删除、恢复项放回回收站，原有数据不动', async () => {
    const deletedAt = ds.bookmarkMap.gone.deletedAt
    h.restore = true
    await run({ categories: [cat('c1')], bookmarks: [bm('a', { categoryId: 'c1' }), bm('b'), bm('gone')] })
    expect(ds.bookmarkMap.gone.deletedAt).toBeFalsy()
    expect(await undoLastImport()).toBe(true)
    expect(ids()).toEqual(['gone', 'mine'])
    expect(ds.categories.some(c => c.id === 'c1')).toBe(false)
    expect(ds.bookmarkMap.gone.deletedAt).toBe(deletedAt)
    expect(readPurged().has('bookmarks:a')).toBe(true)
    expect(readUndo()).toBeNull()
  })

  it('改过的项和它用到的分类保留', async () => {
    await run({ categories: [cat('c1')], bookmarks: [bm('a', { categoryId: 'c1' }), bm('b')] })
    ds.updateBookmark('a', { title: '我改过' })
    await undoLastImport()
    expect(ids()).toEqual(['a', 'gone', 'mine'])
    expect(ds.categories.some(c => c.id === 'c1')).toBe(true)
    expect(h.toasts[h.toasts.length - 1]).toContain('2 项你改过或还在用')
  })

  it('取消确认：什么都不动，记录保留', async () => {
    await run({ bookmarks: [bm('a')] })
    h.confirm.mockResolvedValueOnce(false)
    expect(await undoLastImport()).toBe(false)
    expect(ds.bookmarkMap.a).toBeTruthy()
    expect(readUndo()).toBeTruthy()
  })

  it('撤销记录不含内容，超过 7 天失效', async () => {
    await run({ bookmarks: [bm('a', { title: '敏感标题', password: 'secret' })] })
    const raw = localStorage.getItem('lv_import_undo')!
    expect(raw).not.toContain('敏感标题')
    expect(raw).not.toContain('secret')
    vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 8 * 24 * 3600 * 1000)
    expect(readUndo()).toBeNull()
    vi.restoreAllMocks()
  })

  it('保存失败：整批退回，不留撤销记录', async () => {
    h.restore = true
    h.save.mockResolvedValue(false)
    const before = JSON.stringify(ds.bookmarks)
    await run({ bookmarks: [bm('a'), bm('gone')] })
    expect(JSON.stringify(ds.bookmarks)).toBe(before)
    expect(ds._dirtyIds.has('a')).toBe(false)
    expect(readUndo()).toBeNull()
    expect(h.toasts).toEqual([])
  })
})
