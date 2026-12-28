/**
 * lib/browserBookmarkImport.ts — 从浏览器书签导入（扩展 2.1.1）的统计与转换
 */
import { describe, it, expect } from 'vitest'
import { browserBookmarksToImportData, summarizeBrowserBookmarks } from '../lib/browserBookmarkImport'
import { CAT_UNCATEGORIZED } from '../config/constants'
import type { ExtBrowserBookmark } from '../lib/extPanel'

const bm = (url: string, folder = '', title = 't', addedAt = 0): ExtBrowserBookmark => ({ url, folder, title, addedAt })
const key = (u: string) => u.replace(/\/$/, '')

describe('summarizeBrowserBookmarks', () => {
  it('已有的不算新；浏览器里重复的网址只算一次；只统计新书签涉及的文件夹', () => {
    const items = [bm('https://a.com/', '工作'), bm('https://a.com', '工作'), bm('https://b.com', '学习'), bm('https://c.com', '旧')]
    const s = summarizeBrowserBookmarks(items, new Set(['https://c.com']), key)
    expect(s).toEqual({ total: 4, fresh: 2, existing: 1, folders: ['工作', '学习'], subfolders: [] })
  })
})

describe('browserBookmarksToImportData', () => {
  const items = [bm('https://a.com', '工作', 'A', 1700000000000), bm('https://b.com', '学习', ''), bm('https://c.com', '工作'), bm('https://d.com', '')]

  it('按文件夹：同名分类合用，没有的新建，根目录进未分类；备注留空', () => {
    const d = browserBookmarksToImportData(items, { byFolder: true, existingCategories: [{ id: 'cat-work', name: '工作' }], now: 5 })
    expect(d.categories.map((c) => c.name)).toEqual(['学习'])
    const study = d.categories[0].id
    expect(d.bookmarks.map((b) => b.categoryId)).toEqual(['cat-work', study, 'cat-work', CAT_UNCATEGORIZED])
    expect(d.bookmarks.every((b) => b.notes === '')).toBe(true)
    expect(d.bookmarks[0].createdAt).toBe(1700000000000)
    expect(d.bookmarks[1].createdAt).toBe(5)
    // 空标题用网址代替
    expect(d.bookmarks[1].title).toBe('https://b.com')
    expect(new Set(d.bookmarks.map((b) => b.id)).size).toBe(4)
  })

  it('已删除的同名分类不合用', () => {
    const d = browserBookmarksToImportData([bm('https://a.com', '工作')], { byFolder: true, existingCategories: [{ id: 'old', name: '工作', deletedAt: 1 }] })
    expect(d.categories).toHaveLength(1)
    expect(d.bookmarks[0].categoryId).toBe(d.categories[0].id)
  })

  it('文件夹名与虚拟分类「全部」相同：进未分类，不归到 all', () => {
    const d = browserBookmarksToImportData([bm('https://a.com', '全部')], { byFolder: true, existingCategories: [{ id: 'all', name: '全部' }] })
    expect(d.categories).toEqual([])
    expect(d.bookmarks[0].categoryId).toBe(CAT_UNCATEGORIZED)
  })

  it('不按文件夹：全部进未分类，不建分类', () => {
    const d = browserBookmarksToImportData(items, { byFolder: false, existingCategories: [] })
    expect(d.categories).toEqual([])
    expect(d.bookmarks.every((b) => b.categoryId === CAT_UNCATEGORIZED)).toBe(true)
  })
})
