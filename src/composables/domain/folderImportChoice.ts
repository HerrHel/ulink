/**
 * folderImportChoice.ts — 导入浏览器书签前的统计与「按文件夹分类 / 都放进未分类」选择
 *
 * 扩展读浏览器书签（useExtBrowserTools）与导入书签 HTML 文件（useDataIO）共用，都是按需加载，不进首屏。
 */
import { useDataStore } from '../../stores/data.js'
import { showChoice } from '../../lib/toast.js'
import { summarizeBrowserBookmarks, type BrowserImportSummary } from '../../lib/browserBookmarkImport.js'
import { normalizeSyncUrl } from './syncDedup.js'
import { t, tN } from '../../i18n/index.js'

/** 对照现有书签统计：多少条是新的、涉及哪些文件夹 */
export function summarizeAgainstStore(items: ReadonlyArray<{ url: string; folder: string }>): BrowserImportSummary {
  const existingKeys = new Set<string>()
  for (const b of useDataStore().bookmarks) {
    if (!b.deletedAt && b.url) existingKeys.add(normalizeSyncUrl(b.url) || b.url)
  }
  return summarizeBrowserBookmarks(items, existingKeys, normalizeSyncUrl)
}

/** 让用户选导入方式；没有文件夹时只给「都放进未分类」。取消返回 null */
export async function chooseFolderImport(
  head: string,
  sum: BrowserImportSummary,
  source: 'browser' | 'file',
): Promise<'folders' | 'flat' | null> {
  const list = sum.folders.slice(0, 4).join(t('msg.listSeparator')) + (sum.folders.length > 4 ? '…' : '')
  const options = [
    ...(sum.folders.length
      ? [{
          id: 'folders',
          label: tN('extPanel.bmImportByFolder', sum.fresh),
          description: source === 'file'
            ? tN('extPanel.bmFileByFolderDesc', sum.folders.length, { list })
            : tN('extPanel.bmImportByFolderDesc', sum.folders.length, { list }),
        }]
      : []),
    { id: 'flat', label: tN('extPanel.bmImportFlat', sum.fresh), description: t('extPanel.bmImportFlatDesc') },
  ]
  const choice = await showChoice(head, options, t('extPanel.consentCancel'))
  return choice === 'folders' || choice === 'flat' ? choice : null
}
