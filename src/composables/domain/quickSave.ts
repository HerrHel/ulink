/**
 * quickSave.ts — 首页引导横幅「粘贴网址，一步存下」
 *
 * 不弹表单：标题用分享文字 / 站点知识表，认不出先用域名；登录用户再后台读一次网页标题
 *（noAi，不扣 AI 次数），期间用户自己改过标题就不覆盖。固定存为顶级书签：
 * 与示例书签同站时不弹「子书签 / 同级」选择，也不藏进示例卡片里。
 * 本文件随横幅进首屏（约 2KB）：弱网下懒加载会排在其他分包后面，点「存下」要干等；
 * 站点知识表仍按需加载，不得静态引用。
 */
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'
import { debouncedSaveAppData } from '../../stores/app.js'
import { displayText, domain, favicon, fixUrl, isCompleteUrlCandidate } from '../../utils.js'
import { parseSharedLink } from '../../lib/sharedLink.js'
import { bookmarkDefaults } from '../../lib/bookmarkDefaults.js'
import { isDataHydrated } from '../../lib/dataReady.js'
import { isAiEnabled } from '../../lib/ai/aiEnabled.js'
import { isPrivateUrl } from '../../lib/ai/urlGuard.js'
import { toast } from '../../lib/toast.js'
import { savedWhere, undoSave, pinPlace } from '../../lib/saveNotice.js'
import { t } from '../../i18n/index.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import { findDuplicateBookmarks, loadBookmarkAssist, persistAndAnnounce } from './useBookmark.js'
import type { Bookmark } from '../../types.js'

export type QuickSaveResult =
  | { status: 'saved'; id: string }
  /** 已加进列表，但没写进本机存储；已提示并给了重试 */
  | { status: 'unsaved'; id: string }
  | { status: 'duplicate'; id: string; title: string; where: string }
  | { status: 'invalid' }
  /** 没存成且已另行提示（数据未就绪、数量超限等） */
  | { status: 'failed' }

/** 站点知识表认得出的标题；分包没下载到也不能挡住保存 */
async function knownTitle(url: string): Promise<string> {
  const ds = useDataStore()
  if (!useUIStore().smartFillEnabled) return ''
  try {
    const p = (await loadBookmarkAssist()).getSmartPrefill(url, ds.bookmarks, ds.categories, ds.customAttributes)
    return 'genericTitle' in p && p.genericTitle ? '' : p.title.trim()
  } catch {
    return ''
  }
}

/** 站点知识表约 48KB，弱网要等好几秒：超过这个时间就先用域名存下，名字随后补上 */
const TITLE_WAIT_MS = 1200

/** 存下之后补标题：先是迟到的站点名，再是网页真实标题；用户自己改过名就不再动 */
async function refineTitle(saved: Bookmark, lateTitle: Promise<string> | null, readPage: boolean, autoEdit: (fn: () => void) => void): Promise<void> {
  const ds = useDataStore()
  let last = saved.title
  const apply = (title: string | undefined) => {
    const bm = ds.bookmarkMap[saved.id]
    if (!title || title === last || !bm || bm.deletedAt || bm.title !== last || bm.url !== saved.url) return
    autoEdit(() => ds.updateBookmark(saved.id, { title }))
    last = title
    debouncedSaveAppData()
  }
  try {
    if (lateTitle) apply(await lateTitle)
    if (!readPage) return
    const assist = await loadBookmarkAssist()
    const res = await assist.fetchUrlMetadataAsync(saved.url, ds.categories, ds.customAttributes, { noAi: true })
    if (res.success) apply(res.title)
  } catch { /* 锦上添花，失败不打扰 */ }
}

/** force：库里已有同一页时仍再存一份 */
export async function quickSaveUrl(input: string, force = false): Promise<QuickSaveResult> {
  const shared = parseSharedLink(input)
  const raw = (shared?.url ?? input).trim()
  if (/\s/.test(raw) || !isCompleteUrlCandidate(raw)) return { status: 'invalid' }
  const url = fixUrl(raw)
  if (!url) return { status: 'invalid' }
  if (!isDataHydrated()) {
    toast(t('msg.dataNotReady'), false)
    return { status: 'failed' }
  }

  // 下面要等标题识别：存到哪由点「存下」那一刻决定，途中切分类不影响
  const here = pinPlace()
  const ui = useUIStore()
  const catId = ui.curCat

  const known = shared?.title ? null : knownTitle(url)
  const quick = known
    ? await Promise.race([known, new Promise<null>((r) => { setTimeout(() => r(null), TITLE_WAIT_MS) })])
    : shared!.title
  if (!here()) return { status: 'failed' }
  const ds = useDataStore()
  // 查重放在等待之后：中间没有别的异步，不会重复写入
  const exact = force ? null : findDuplicateBookmarks(url).exact
  if (exact) return { status: 'duplicate', id: exact.id, title: displayText(exact.title) || domain(url), where: savedWhere(exact) }

  const cat = catId === CAT_ALL ? undefined : ds.categoryMap[catId]
  const bm: Bookmark = {
    ...bookmarkDefaults(ds.nextBookmarkOrder()),
    title: quick || domain(url),
    url,
    username: '',
    password: '',
    notes: '',
    icon: favicon(url),
    categoryId: cat && !cat.deletedAt ? cat.id : CAT_UNCATEGORIZED,
    parentId: null,
    attributes: {},
  }
  if (ds.addBookmark(bm) === false) return { status: 'failed' }
  const undo = undoSave(bm.id)
  const written = await persistAndAnnounce(bm, undo.run, here)

  // 读网页的接口只对登录用户开放；分享文字里的标题通常比网页标题准
  const readPage = !!known && ui.smartFillEnabled && isAiEnabled() && useAuthStore().isLoggedIn && !isPrivateUrl(url)
  const late = quick === null ? known : null
  if (late || readPage) void refineTitle(bm, late, readPage, undo.autoEdit)
  return { status: written ? 'saved' : 'unsaved', id: bm.id }
}
