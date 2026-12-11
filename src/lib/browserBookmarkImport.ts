/**
 * browserBookmarkImport.ts — 「从浏览器书签导入」的纯函数（扩展 2.1.1，侧边栏模式）
 *
 * 扩展读出浏览器书签树、展开成 { title, url, folder, addedAt } 列表交给主站（协议见 lib/extPanel.ts）。
 * 这里只做两件事，不碰 Store：
 * - summarizeBrowserBookmarks：数一数有多少条是新的、多少条与链里已有（同网址按同步去重键判定）、涉及几个文件夹；
 * - browserBookmarksToImportData：转成导入流程（useDataIO.importFromDataInternal）吃的 AppData 片段。
 *   byFolder=true 时第一层文件夹变成分类：与链里已有同名分类直接合用，否则新建；不在文件夹里的进未分类。
 * 备注一律留空（与导入 HTML 收藏夹一致：文件夹名不写进备注）。
 */
import { CAT_UNCATEGORIZED } from '../config/constants.js'
import { newBookmarkId, newId } from './newId.js'
import type { ExtBrowserBookmark } from './extPanel.js'
import type { AppData, Bookmark, Category } from '../types.js'

export interface BrowserImportSummary {
  /** 浏览器里的书签条数（http/https） */
  total: number
  /** 与链里还没有的条数（浏览器里重复的网址只算一次） */
  fresh: number
  /** 与链里已有的条数 */
  existing: number
  /** 新书签涉及的第一层文件夹名（去重，保持出现顺序） */
  folders: string[]
}

export function summarizeBrowserBookmarks(
  items: readonly ExtBrowserBookmark[],
  existingKeys: ReadonlySet<string>,
  urlKey: (url: string) => string,
): BrowserImportSummary {
  const seen = new Set<string>()
  const folders: string[] = []
  const folderSeen = new Set<string>()
  let fresh = 0
  let existing = 0
  for (const it of items) {
    const key = urlKey(it.url) || it.url
    if (existingKeys.has(key)) { existing++; continue }
    if (seen.has(key)) continue
    seen.add(key)
    fresh++
    const f = it.folder.trim()
    if (f && !folderSeen.has(f)) { folderSeen.add(f); folders.push(f) }
  }
  return { total: items.length, fresh, existing, folders }
}

export function browserBookmarksToImportData(
  items: readonly ExtBrowserBookmark[],
  opts: {
    byFolder: boolean
    existingCategories: ReadonlyArray<Pick<Category, 'id' | 'name' | 'deletedAt'>>
    now?: number
  },
): Pick<AppData, 'categories' | 'bookmarks' | 'customAttributes' | 'siblingGroups'> {
  const now = opts.now ?? Date.now()
  const byName = new Map<string, string>()
  for (const c of opts.existingCategories) {
    if (!c.deletedAt && c.name) byName.set(c.name.trim(), c.id)
  }
  const categories: AppData['categories'] = []
  const bookmarks: Bookmark[] = []

  function categoryFor(folder: string): string {
    const name = folder.trim()
    if (!opts.byFolder || !name) return CAT_UNCATEGORIZED
    const hit = byName.get(name)
    if (hit) return hit
    const id = newId('cat', categories.length)
    byName.set(name, id)
    categories.push({ id, name, icon: 'star', color: '', order: categories.length })
    return id
  }

  for (const it of items) {
    bookmarks.push({
      id: newBookmarkId(bookmarks.length),
      title: it.title.trim() || it.url,
      url: it.url,
      username: '',
      password: '',
      notes: '',
      icon: '',
      categoryId: categoryFor(it.folder),
      parentId: null,
      order: bookmarks.length,
      useCount: 0,
      attributes: {},
      isExpanded: false,
      // 浏览器给的是毫秒时间戳
      createdAt: it.addedAt > 0 ? it.addedAt : now,
      updatedAt: now,
    })
  }
  return { categories, bookmarks, customAttributes: [], siblingGroups: [] }
}
