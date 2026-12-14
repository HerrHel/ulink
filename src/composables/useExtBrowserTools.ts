/**
 * useExtBrowserTools — 扩展 2.1.1 的主站侧编排（侧边栏模式，按需加载，不进首屏）
 *
 * 1. 从浏览器书签导入：用户点按钮 → 外壳借这次点击申请「读取书签」权限并读出书签树 → 这里确认后
 *    交给通用导入流程（同网址跳过，不覆盖已有数据；可选按第一层文件夹建分类）。
 * 2. 划词保存与已收藏提示：开关（同样借点击申请浏览器权限）；开启期间把已收藏网站的哈希索引推给扩展。
 *
 * 发起请求的两个函数（requestBrowserBookmarks / setWebAssist(true)）必须在点击处理里同步调用：
 * 外壳要借用户的这次点击向浏览器申请权限，中间隔了 await 会被浏览器拒绝。
 */
import { watch } from 'vue'
import { useExtPanelStore } from '../stores/extPanel.js'
import { useDataStore } from '../stores/data.js'
import { useUIStore } from '../stores/ui.js'
import { postToExtension } from './extPanelChannel.js'
import { importFromDataInternal } from './domain/useDataIO.js'
import { normalizeSyncUrl } from './domain/syncDedup.js'
import { whenDataReady } from '../lib/dataReady.js'
import { browserBookmarksToImportData, summarizeBrowserBookmarks } from '../lib/browserBookmarkImport.js'
import { buildSiteIndex } from '../lib/extSiteIndex.js'
import { showChoice, toast } from '../lib/toast.js'
import { t, tN } from '../i18n/index.js'
import type { ExtInboundMessage } from '../lib/extPanel.js'

const PENDING_TIMEOUT_MS = 60000
let _bmTimer: ReturnType<typeof setTimeout> | null = null
let _assistTimer: ReturnType<typeof setTimeout> | null = null

// ── 从浏览器书签导入 ──

/** 点「从浏览器书签导入」：必须在点击处理里同步调用 */
export function requestBrowserBookmarks(): void {
  const store = useExtPanelStore()
  store.bookmarksPending = true
  postToExtension({ type: 'bookmarks-request' })
  if (_bmTimer) clearTimeout(_bmTimer)
  _bmTimer = setTimeout(() => { store.bookmarksPending = false }, PENDING_TIMEOUT_MS)
}

/** 扩展读完书签（或用户没给权限） */
export async function handleBrowserBookmarks(msg: Extract<ExtInboundMessage, { type: 'browser-bookmarks' }>): Promise<void> {
  const store = useExtPanelStore()
  store.bookmarksPending = false
  if (_bmTimer) { clearTimeout(_bmTimer); _bmTimer = null }
  if (!msg.ok) {
    toast(msg.reason === 'denied' ? t('extPanel.bmImportDenied') : t('extPanel.bmImportFailed'), false)
    return
  }
  if (!msg.items.length) {
    toast(t('extPanel.bmImportEmpty'), false)
    return
  }
  await whenDataReady()
  const ds = useDataStore()
  const existingKeys = new Set<string>()
  for (const b of ds.bookmarks) {
    if (!b.deletedAt && b.url) existingKeys.add(normalizeSyncUrl(b.url) || b.url)
  }
  const sum = summarizeBrowserBookmarks(msg.items, existingKeys, normalizeSyncUrl)
  if (!sum.fresh) {
    toast(tN('extPanel.bmImportAllExist', sum.total), true)
    return
  }
  const head = tN('extPanel.bmImportFound', sum.total) +
    (sum.existing ? tN('extPanel.bmImportExisting', sum.existing) : '') +
    (msg.total > msg.items.length ? t('extPanel.bmImportTruncated', { n: msg.items.length }) : '')
  const options = [
    ...(sum.folders.length
      ? [{
          id: 'folders',
          label: tN('extPanel.bmImportByFolder', sum.fresh),
          description: tN('extPanel.bmImportByFolderDesc', sum.folders.length, { list: sum.folders.slice(0, 4).join('、') + (sum.folders.length > 4 ? '…' : '') }),
        }]
      : []),
    { id: 'flat', label: tN('extPanel.bmImportFlat', sum.fresh), description: t('extPanel.bmImportFlatDesc') },
  ]
  const choice = await showChoice(head, options, t('extPanel.consentCancel'))
  if (choice !== 'folders' && choice !== 'flat') return
  const data = browserBookmarksToImportData(msg.items, { byFolder: choice === 'folders', existingCategories: ds.categories })
  importFromDataInternal(data, t('extPanel.bmImportSource'))
}

// ── 划词保存与已收藏提示 ──

/** 开 / 关；开启时必须在点击处理里同步调用 */
export function setWebAssist(on: boolean): void {
  const store = useExtPanelStore()
  if (!on) {
    postToExtension({ type: 'assist-disable' })
    store.caps = { ...store.caps, webAssistOn: false }
    toast(t('extPanel.assistTurnedOff'))
    return
  }
  store.assistPending = true
  postToExtension({ type: 'assist-enable' })
  if (_assistTimer) clearTimeout(_assistTimer)
  _assistTimer = setTimeout(() => { store.assistPending = false }, PENDING_TIMEOUT_MS)
}

/** 恢复所有隐藏了「存到与链」按钮的网站 */
export function unhideWebAssist(): void {
  const store = useExtPanelStore()
  postToExtension({ type: 'assist-unhide' })
  store.caps = { ...store.caps, webAssistHidden: 0 }
  toast(t('extPanel.assistUnhidden'))
}

export function handleAssistResult(msg: Extract<ExtInboundMessage, { type: 'assist' }>): void {
  const store = useExtPanelStore()
  store.assistPending = false
  if (_assistTimer) { clearTimeout(_assistTimer); _assistTimer = null }
  store.caps = { ...store.caps, webAssistOn: msg.on }
  if (msg.source !== 'dialog') return
  if (msg.on) {
    toast(t('extPanel.assistTurnedOn'))
    _lastIndexKey = ''
    void pushSiteIndex()
  } else {
    toast(t('extPanel.assistDeclined'), false)
  }
}

let _syncInstalled = false
let _lastIndexKey = ''
let _indexTimer: ReturnType<typeof setTimeout> | null = null

async function pushSiteIndex(): Promise<void> {
  const store = useExtPanelStore()
  // 私密空间里的书签不进索引：身处私密空间时不推（保留上次在主空间推的那份）
  if (!store.active || !store.caps.webAssistOn || useUIStore().curSpace !== 'main') return
  await whenDataReady()
  const hashes = await buildSiteIndex(useDataStore().bookmarks)
  hashes.sort()
  const key = hashes.join(',')
  if (key === _lastIndexKey) return
  _lastIndexKey = key
  postToExtension({ type: 'site-index', hashes })
}

/** 开启期间，书签增删改后（防抖）把网站索引推给扩展；由 useExtPanel 在扩展报告已开启时调用 */
export function startSiteIndexSync(): void {
  if (_syncInstalled) { void pushSiteIndex(); return }
  _syncInstalled = true
  const ds = useDataStore()
  const ui = useUIStore()
  const store = useExtPanelStore()
  watch(
    () => [store.caps.webAssistOn, ui.curSpace, ds.bookmarks, ds.bookmarks.length, ds._saveCount] as const,
    () => {
      if (_indexTimer) clearTimeout(_indexTimer)
      _indexTimer = setTimeout(() => { void pushSiteIndex() }, 1500)
    },
  )
  void pushSiteIndex()
}

/** 仅测试用 */
export function __resetExtBrowserToolsForTest(): void {
  _syncInstalled = false
  _lastIndexKey = ''
  if (_indexTimer) clearTimeout(_indexTimer)
  if (_bmTimer) clearTimeout(_bmTimer)
  if (_assistTimer) clearTimeout(_assistTimer)
  _indexTimer = _bmTimer = _assistTimer = null
}
