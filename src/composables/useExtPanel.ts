/**
 * useExtPanel — 扩展侧边栏模式的消息收发与保存编排
 *
 * 只在 /app?mode=panel 且被扩展 iframe 嵌入时启用（判定见 lib/extPanel.ts）：
 * - 收：扩展推送当前标签页（切换 / 刷新标签时），以及快捷键触发的「保存当前页」；
 * - 发：ready（握手）与 matched（当前页是否已收藏，扩展据此显示角标）；
 * - 保存：复用主站的新增书签弹窗，所以 AI 预填、个性化、查重、加密、同步全部与主站一致，
 *   扩展侧不再有任何写库逻辑。
 */
import { watch } from 'vue'
import { samePageKey } from '../lib/samePage.js'
import { fixUrl } from '../utils.js'
import { useExtPanelStore } from '../stores/extPanel.js'
import { useDataStore } from '../stores/data.js'
import {
  PANEL_MODE_SESSION_KEY,
  detectPanelMode,
  guessParentOrigin,
  isExtensionOrigin,
  parseInboundMessage,
} from '../lib/extPanel.js'
import { getParentOrigin, postToExtension as post, setParentOrigin } from './extPanelChannel.js'
import { findDuplicateBookmarks, askSamePage, openBmModal, bmForm, autoFetchFromUrl } from './domain/useBookmark.js'
import { whenDataReady } from '../lib/dataReady.js'
import { markWebSaved, markWebSaveReady } from '../lib/retentionPrompts.js'
import { saveAppData } from '../stores/app.js'
import { cleanWebTitle } from '../lib/webTitle.js'

let _installed = false
let _cleanup: (() => void) | null = null
// 密码代填只允许发行版可信外壳。新增商店时同步扩展 ID 与网关嵌入白名单。
const PASSWORD_FILL_PARENT = 'chrome-extension://epjlkfndeonlpjocdafoiaomdigopeeh'
/** 上次回报给扩展的「网址|是否已收藏」，相同则不重复发送 */
let _lastMatchedKey = ''

function readSessionFlag(): string | null {
  try { return sessionStorage.getItem(PANEL_MODE_SESSION_KEY) } catch { return null }
}

function isFramed(): boolean {
  try { return window.self !== window.top } catch { return true }
}

/** 打开新增书签弹窗并预填当前页；已收藏则直接打开编辑 */
export async function openPanelSave(): Promise<void> {
  const tab = useExtPanelStore().tab
  if (!tab) return
  await openSaveForPage(tab)
}

/** 把选中的文字接到备注末尾，由用户在弹窗里确认后才保存。整段相同才算重复：只是某句话里的几个字也要加上 */
function appendSelection(selection: string): void {
  if (!`\n\n${bmForm.notes.trim()}\n\n`.includes(`\n\n${selection}\n\n`)) {
    bmForm.notes = [bmForm.notes, selection].filter(Boolean).join('\n\n')
    bmForm._userEditedNotes = true
  }
  bmForm._revealNotes++
}

/**
 * 在网页上点「存到与链」、右键或快捷键发来的保存。
 * 同一页可以接着摘：已收藏的打开编辑并接在原备注后面；这一页的弹窗还开着时直接接在里面，不重置没保存的内容。
 */
export async function savePageFromExtension(): Promise<void> {
  const tab = useExtPanelStore().tab
  if (!tab) return
  await whenDataReady()
  const selection = tab.selection.trim()
  if (bmForm.isOpen && bmForm.url && samePageKey(bmForm.url) === samePageKey(tab.url)) {
    if (selection) appendSelection(selection)
    return
  }
  const existingId = findDuplicateBookmarks(tab.url).exact?.id
  await openSaveForPage(tab)
  if (selection && existingId && bmForm.isOpen && bmForm.id === existingId) appendSelection(selection)
}

/**
 * 为一个网页打开保存弹窗：已收藏则打开编辑，否则新增并预填标题 / 备注，再交给 AI 补齐。
 * 侧边栏「保存当前页」与「把网页上的链接拖进来」共用；ask：已收藏时先问（拖进来的链接事先看不到是否收藏过）。
 */
export async function openSaveForPage(tab: { url: string; title: string; selection?: string; description?: string }, ask = false): Promise<void> {
  await whenDataReady()
  const exact = findDuplicateBookmarks(tab.url).exact
  const choice = exact && ask ? await askSamePage(exact) : 'view'
  if (!choice) return
  if (exact && choice === 'view') {
    await openBmModal(exact.id)
    return
  }
  await openBmModal()
  if (exact) bmForm._confirmedKey = samePageKey(tab.url)
  bmForm.url = tab.url
  // 标题用浏览器给的真实网页标题（去掉站点品牌尾巴）。
  // _userEditedTitle=true：本地「按网址路径猜标题」的预填不得覆盖它（猜的比真标题差）；
  // _autoTitle 同值：AI 提炼出更好的标题时仍可替换（AI 只在 title === _autoTitle 时覆盖），
  // 用户一旦手改，title 与 _autoTitle 不再相等，AI 也不会再动。
  const title = cleanWebTitle(tab.title, tab.url) || tab.title
  bmForm.title = title
  bmForm._autoTitle = title
  bmForm._userEditedTitle = !!title
  // 网页自带的简介：本地猜不出备注时用它，登录用户随后仍由 AI 提炼替换
  if (tab.description) bmForm._pageNotes = { url: fixUrl(tab.url), text: tab.description }
  // 用户划选的文字是用户意图，作为备注保留，不让 AI 覆盖
  if (tab.selection) {
    bmForm.notes = tab.selection
    bmForm._userEditedNotes = true
    bmForm._revealNotes++
  }
  autoFetchFromUrl()
}

/**
 * 在 App 根组件 setup 中尽早调用；返回是否处于侧栏模式。
 * env 仅供单测注入（jsdom 里无法真的被 iframe 嵌入）。
 */
export function useExtPanel(env: { framed?: boolean; ancestorOrigins?: ArrayLike<string> } = {}): boolean {
  const store = useExtPanelStore()
  if (_installed) return store.active
  _installed = true

  const active = detectPanelMode({
    search: window.location.search,
    isFramed: env.framed ?? isFramed(),
    sessionFlag: readSessionFlag(),
  })
  store.active = active
  if (!active) return false

  try { sessionStorage.setItem(PANEL_MODE_SESSION_KEY, '1') } catch { /* 存储受限时仅本次有效 */ }
  // 侧边栏能打开就说明扩展已装好，主页面不再引导安装
  markWebSaveReady()
  setParentOrigin(guessParentOrigin(env.ancestorOrigins ?? window.location.ancestorOrigins))

  const onMessage = (e: MessageEvent) => {
    if (e.source !== window.parent || !isExtensionOrigin(e.origin)) return
    // 首条合法消息确定父 origin；之后只认同一个
    const known = getParentOrigin()
    if (known && e.origin !== known) return
    const msg = parseInboundMessage(e.data)
    if (!msg) return
    setParentOrigin(e.origin)
    if (msg.type === 'tab') store.tab = msg.tab
    else if (msg.type === 'save') void savePageFromExtension()
    else if (msg.type === 'caps') {
      store.caps = msg.caps
      // 划词保存与已收藏提示开着：同步已收藏网站索引（按需加载）
      if (msg.caps.webAssistOn) void import('./useExtBrowserTools.js').then((m) => m.startSiteIndexSync())
    }
    // 「在网页上保存密码」只在扩展发来这两类消息时才用到：按需加载，不进首屏（包体预算的首屏请求数）。
    // 两者都不依赖用户手势，晚一拍执行无妨
    else if (msg.type === 'consent') void import('./useExtCredentials.js').then((m) => m.handleConsentResult(msg))
    else if (msg.type === 'credential') void import('./useExtCredentials.js').then((m) => m.openCredentialSave(msg.credential))
    // 2.1.1：从浏览器书签导入 / 划词保存开关结果，同样按需加载
    else if (msg.type === 'browser-bookmarks') void import('./useExtBrowserTools.js').then((m) => m.handleBrowserBookmarks(msg))
    else if (msg.type === 'assist') void import('./useExtBrowserTools.js').then((m) => m.handleAssistResult(msg))
    else if (msg.type === 'captions-result') void import('./useExtCaptions.js').then((m) => m.receiveCaptions(msg))
    else if (e.origin === PASSWORD_FILL_PARENT && msg.type === 'fill-request') {
      void import('./useExtPasswordFill.js').then((m) => m.requestPasswordFill(msg))
    } else if (e.origin === PASSWORD_FILL_PARENT && msg.type === 'fill-result') {
      void import('./useExtPasswordFill.js').then((m) => m.notifyPasswordFillResult(msg.ok))
    }
  }
  window.addEventListener('message', onMessage)

  // 当前页 ↔ 书签库任一变化都重新判定「是否已收藏」，并回报扩展
  const ds = useDataStore()
  // 不 deep 监听整个书签数组（几千条时代价高）：数组引用变化覆盖跨实例重载，条数覆盖增删，
  // _saveCount 覆盖编辑 / 恢复 / 同步落盘
  const stopWatch = watch(
    () => [store.tab?.url, ds.bookmarks, ds.bookmarks.length, ds._saveCount] as const,
    async () => {
      await whenDataReady()
      const url = store.tab?.url
      const exact = url ? findDuplicateBookmarks(url).exact : null
      store.matchedId = exact ? exact.id : null
      const key = url ? url + '|' + (exact ? '1' : '0') : ''
      if (url && key !== _lastMatchedKey) {
        // 同一页由未收藏变为已收藏：刚在侧边栏加上，写进本机了才算存成
        if (exact && _lastMatchedKey === url + '|0') void saveAppData().then((ok) => { if (ok) markWebSaved() })
        _lastMatchedKey = key
        post({ type: 'matched', url, saved: !!exact })
      }
    },
    { immediate: true },
  )
  _cleanup = () => {
    window.removeEventListener('message', onMessage)
    stopWatch()
  }

  // 握手不含任何数据，Firefox 无 ancestorOrigins 时允许广播，扩展收到后再推标签页
  post({ type: 'ready' }, true)
  return true
}

/** 仅测试用：重置模块级状态 */
export function __resetExtPanelForTest(): void {
  _cleanup?.()
  _cleanup = null
  _installed = false
  setParentOrigin(null)
  _lastMatchedKey = ''
}
