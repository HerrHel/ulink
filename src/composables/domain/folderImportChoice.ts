/**
 * folderImportChoice.ts — 导入浏览器书签前的统计（按文件夹分类的选择在导入预览里做）
 *
 * 扩展读浏览器书签（useExtBrowserTools）与导入书签 HTML 文件（useDataIO）共用，都是按需加载，不进首屏。
 */
import { useDataStore } from '../../stores/data.js'
import { summarizeBrowserBookmarks, type BrowserImportSummary } from '../../lib/browserBookmarkImport.js'
import { normalizeSyncUrl } from './syncDedup.js'

/** 对照现有书签统计：多少条是新的、涉及哪些文件夹 */
export function summarizeAgainstStore(items: ReadonlyArray<{ url: string; folder: string; subfolders?: readonly string[] }>): BrowserImportSummary {
  const existingKeys = new Set<string>()
  for (const b of useDataStore().bookmarks) {
    if (!b.deletedAt && b.url) existingKeys.add(normalizeSyncUrl(b.url) || b.url)
  }
  return summarizeBrowserBookmarks(items, existingKeys, normalizeSyncUrl)
}
