import { reactive } from 'vue'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useToastStore } from '../../stores/toast.js'
import { saveAppData, debouncedSaveAppData } from '../../stores/app.js'
import { useExtPanelStore } from '../../stores/extPanel.js'
import { favicon, domain, fixUrl, displayText } from '../../utils.js'
import { parseSharedLink } from '../../lib/sharedLink.js'
import { useAuthStore } from '../../stores/auth.js'

import { toast, toastWithUndo, toastWithAction, showConfirm, showChoice } from '../../lib/toast.js'
import { savedMessage, savedWhere, undoSave, pinPlace } from '../../lib/saveNotice.js'
import { t } from '../../i18n/index.js'
import { collectDescendantIds } from '../../lib/collectSubIds.js'
import { bookmarkDefaults } from '../../lib/bookmarkDefaults.js'
import { pushNavState } from '../interaction/navState.js'
import { previewIconUrl as previewIconUrlBase, clearIcon as clearIconBase } from '../ui/useIconPreview.js'
import { rememberAiSuggestion } from '../../lib/ai/styleSamples.js'
import { isPrivateUrl } from '../../lib/ai/urlGuard.js'
import { isAiEnabled } from '../../lib/ai/aiEnabled.js'
import { isPrivateAiBlocked } from '../../lib/privateSpace.js'
import { useEntitlement, refreshAiAccessSoon } from './useEntitlement.js'
import type { SmartIntakeResult } from '../../lib/ai/smartIntake.js'
import { safeDecodePassword, safeBtoa, encrypt, decryptPasswordWithKey, isUnreadablePassword, isThreePartCipher } from '../../crypto.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import type { Bookmark, EncryptedPassword } from '../../types.js'
import { isDataHydrated } from '../../lib/dataReady.js'
import { isUrlSuffixVariant, findBestParentBookmark, suffixMatcher } from '../../lib/bookmarkDedup.js'
import { samePageKey } from '../../lib/samePage.js'
import { isChunkBlocked } from '../../lib/offlineChunk.js'
export { isUrlSuffixVariant, findBestParentBookmark }

/** 智能预填能力（规则分类 / 站点知识表 / 习惯学习 / 元数据提取）：弹窗打开时加载，不进首屏 */
type BookmarkAssist = typeof import('../../lib/ai/bookmarkAssist.js')
let _assist: BookmarkAssist | null = null
export async function loadBookmarkAssist(): Promise<BookmarkAssist> {
  // 离线拿不到时不发请求：失败会被浏览器记住，联网后再用只能整页刷新
  if (!_assist && isChunkBlocked()) throw new Error('offline')
  _assist ??= await import('../../lib/ai/bookmarkAssist.js')
  return _assist
}

/**
 * 查找与指定URL重复或后缀变体的书签
 * 返回找到的书签和类型（exact: 完全重复, suffix: 后缀变体）
 * @param excludeIds 要排除的书签ID列表（编辑模式下排除自身等）
 * @param excludeParentId 要排除的父书签ID（添加子书签时排除父书签及其祖先）
 */
export function findDuplicateBookmarks(url: string, excludeIds?: string[], excludeParentId?: string, exactOnly = false): { exact: Bookmark | null; suffix: Bookmark | null } {
  const ds = useDataStore()
  const excludeSet = new Set(excludeIds || [])

  // 如果指定了 excludeParentId，收集其祖先链（包括自身）
  if (excludeParentId) {
    let pid: string | null = excludeParentId
    const visited = new Set<string>()
    while (pid && !visited.has(pid)) {
      visited.add(pid)
      excludeSet.add(pid)
      const parent: Bookmark | undefined = ds.bookmarkMap[pid]
      pid = parent?.parentId || null
    }
  }

  const matchesSuffix = exactOnly ? null : suffixMatcher(url, ds.bookmarks.length)

  let exact: Bookmark | null = null
  let suffix: Bookmark | null = null
  const key = samePageKey(url)

  // exact = 同一页（口径见 lib/samePage.ts），网址一字不差的优先
  for (const bm of ds.bookmarks) {
    if (bm.deletedAt || excludeSet.has(bm.id)) continue
    if (key && samePageKey(bm.url) === key) {
      if (bm.url === url) { exact = bm; break }
      exact ??= bm
      continue
    }
    // 后缀变体候选：必须是顶层书签（!bm.parentId），子书签不可作为后缀推断的父级
    if (!suffix && !bm.parentId && matchesSuffix?.(bm)) {
      suffix = bm
    }
  }

  return { exact, suffix }
}

interface BmFormState {
  id: string
  title: string
  url: string
  username: string
  password: string
  notes: string
  icon: string
  iconDark: string
  categoryId: string
  parentId: string | null
  attributes: Record<string, boolean>
  isOpen: boolean
  isEdit: boolean
  addToGroupMode: boolean
  showPassword: boolean
  logoPreviewVisible: boolean
  logoPreviewUrl: string
  logoPreviewText: string
  iconPreviewVisible: boolean
  iconPreviewUrl: string
  clearIconVisible: boolean
  aiSuggestCatId: string | null
  aiSuggestAttrIds: string[]
  aiApplied: boolean
  _fetchTimer: ReturnType<typeof setTimeout> | null
  isAiFetching: boolean
  aiFetchedSuccess: boolean
  /** 当前网址的预填结果确实由 AI 提炼（用过 1 次 AI）；免费用户据此决定「AI 补全」按钮是否还可点 */
  aiRefined: boolean
  candidateUsernames: string[]
  _autoTitle: string
  /** 标题取自分享文字时对应的网址：网址没变就不让自动预填 / 网页标题覆盖它 */
  _shareTitleUrl: string
  /** 扩展从网页里读到的自带简介：按网址猜不出备注时用它；换了网址即不再适用 */
  _pageNotes: { url: string; text: string } | null
  /** 只认得出是哪个平台的内容页（如某个 B 站视频），认不出具体标题：提示用户自己写 */
  titleUnknown: boolean
  _autoNotes: string
  _autoIcon: string
  _autoAttrIds: string[]
  _autoCategoryId: string
  _autoParentId: string | null
  /** AI（服务端 ai=used）实际填入表单的原值：保存时与最终值对比，学习用户的修正习惯 */
  _aiOrigin: { title?: string; notes?: string; category?: string } | null
  _userEditedTitle: boolean
  _userEditedNotes: boolean
  _userEditedAttrs: boolean
  _userEditedCategory: boolean
  _userEditedParent: boolean
  /**
   * 本次保存的密码必须端到端加密（扩展「保存网站密码」写入的密码）：E2E 未启用时拒绝保存，
   * 绝不走下面的 base64 旧版兼容分支（等同明文）。每次打开弹窗都重置为 false。
   */
  _requireEncryption: boolean
  /** 用户已决定「仍然保存 / 作为同级或子书签」的网址（samePageKey），同一次填写不重复问 */
  _confirmedKey: string
  /** 网页上选中的文字刚写进备注：每次加 1，弹窗据此展开「更多」并滚到备注 */
  _revealNotes: number
  /** 原密码是密文但没解出来：框里为空不代表用户清空了，保存时沿用原值 */
  _pwUnread: boolean
}

/**
 * Reactive form state for BookmarkModal.
 * Replaces all DOM getElementById/readElementById operations.
 */
export const bmForm = reactive<BmFormState>({
  id: '',
  title: '',
  url: '',
  username: '',
  password: '',
  notes: '',
  icon: '',
  iconDark: '',
  categoryId: '',
  parentId: null,
  attributes: {},
  isOpen: false,
  isEdit: false,
  addToGroupMode: false,
  showPassword: false,
  logoPreviewVisible: false,
  logoPreviewUrl: '',
  logoPreviewText: '',
  iconPreviewVisible: false,
  iconPreviewUrl: '',
  clearIconVisible: false,
  aiSuggestCatId: null,
  aiSuggestAttrIds: [],
  aiApplied: false,
  _fetchTimer: null,
  isAiFetching: false,
  aiFetchedSuccess: false,
  aiRefined: false,
  candidateUsernames: [],
  _autoTitle: '',
  _shareTitleUrl: '',
  _pageNotes: null,
  titleUnknown: false,
  _autoNotes: '',
  _autoIcon: '',
  _autoAttrIds: [],
  _autoCategoryId: '',
  _autoParentId: null,
  _aiOrigin: null,
  _userEditedTitle: false,
  _userEditedNotes: false,
  _userEditedAttrs: false,
  _userEditedCategory: false,
  _requireEncryption: false,
  _confirmedKey: '',
  _revealNotes: 0,
  _pwUnread: false,
  _userEditedParent: false,
})

export function openBookmark(bm: Bookmark) {
  if (!bm?.url) return
  // S1：fixUrl 对 javascript:/data: 等危险 scheme 返回空串，此时阻止弹窗导航并提示。
  const safeUrl = fixUrl(bm.url)
  if (!safeUrl) {
    toast(t('msg.unsafeUrlBlocked'), false)
    return
  }
  const ds = useDataStore()
  // R-RESURRECT：计数走静默累加（不标脏/不刷 updatedAt）——点开书签不再生成同步
  // op，避免离线积压的存活快照上线后复活远端墓碑。
  ds.bumpBookmarkUseCount(bm.id)
  debouncedSaveAppData()
  const ui = useUIStore()
  const extPanel = useExtPanelStore()
  if (extPanel.active && ui.curSpace === 'main' && !ui.shareMode && /^https?:\/\//i.test(bm.url)) {
    extPanel.readerBookmarkId = bm.id
    return
  }
  // noopener：否则打开的网站能通过 window.opener 把与链这一页换成仿冒页面
  window.open(safeUrl, '_blank', 'noopener')
}

export function visit(e: Event | null, id?: string) {
  if (e?.target && (e.target as HTMLElement).closest?.('button, input, .btn-xs, .card-actions, .group-body, [contenteditable="true"]')) return
  const bmId = id || (e?.target as HTMLElement)?.closest?.('.card[data-id]')?.getAttribute('data-id')
  if (!bmId) return
  const ds = useDataStore()
  openBookmark(ds.bookmarkMap[bmId])
}

let _opening = false
export async function openBmModal(editId?: string) {
  if (_opening) return
  _opening = true
  try {
    const ds = useDataStore()
    const ui = useUIStore()
    const bm = editId ? ds.bookmarkMap[editId] : null
    // 上一次保存留下的「修改 / 查看」不再压在表单上面
    const notice = useToastStore()
    if (notice.undoToast?.extra) notice.dismissUndo()

    bmForm.id = bm?.id || ''
    // E2E 密文（未解锁/解不开）不进编辑框：displayText 过滤为空，避免密文长串进表单
    //（保存时 saveBm 的密文检测会阻止覆盖，见 saveBm 原值密文保护）
    bmForm.title = displayText(bm?.title)
    bmForm.url = displayText(bm?.url)
    bmForm.username = displayText(bm?.username)
    bmForm.notes = displayText(bm?.notes)
    bmForm.icon = bm?.icon || ''
    bmForm.iconDark = bm?.iconDark || ''
    bmForm.categoryId = editId ? (bm?.categoryId || '') : (ui.curCat === CAT_ALL ? CAT_UNCATEGORIZED : ui.curCat)
    bmForm.parentId = bm?.parentId || null
    bmForm.attributes = bm?.attributes ? { ...bm.attributes } : {}
    bmForm.isEdit = !!editId
    bmForm.showPassword = false
    bmForm.logoPreviewVisible = false
    bmForm.logoPreviewUrl = ''
    bmForm.logoPreviewText = ''
    bmForm.iconPreviewVisible = !!bm?.icon
    bmForm.iconPreviewUrl = bm?.icon || ''
    bmForm.clearIconVisible = !!bm?.icon

    // 密码：E2E 加密 → 用缓存密钥解密 / 旧版 base64 → 解码 / 空 → 留空
    // 展示链路对齐：解密统一走 decryptPasswordWithKey（与 BookmarkCard 卡片路径一致）。
    // 旧实现此处用 decrypt(raw, cryptoKey)——decrypt 对「三段但 GCM 认证失败」降级返回
    // 原 ciphertext 串，换设备/改主密码后旧 key 加密的密文用新 key 解会把 salt.iv.data
    // 长串回吐进编辑框（用户报的「密码乱码」）。decryptPasswordWithKey 解不开返空串，
    // 与 crypto 的既定展示语义一致，绝不把密文形态泄漏给 UI（其内部已 catch，无需外层 try）。
    const pw = bm?.password
    const isEncryptedPw = Boolean(
      (pw && typeof pw === 'object' && (pw as EncryptedPassword).encrypted) ||
      (typeof pw === 'string' && isThreePartCipher(pw))
    )
    if (isEncryptedPw) {
      const e2eStore = useE2EStore()
      if (e2eStore.isUnlocked && e2eStore.cryptoKey) {
        bmForm.password = await decryptPasswordWithKey(pw, e2eStore.cryptoKey as CryptoKey)
      } else {
        // P1：按需引导 — 编辑已加密书签时自动弹解锁
        const unlocked = await new Promise<boolean>(resolve => {
          e2eStore.pendingUnlock.push(resolve)
        })
        if (unlocked && e2eStore.cryptoKey) {
          bmForm.password = await decryptPasswordWithKey(pw, e2eStore.cryptoKey as CryptoKey)
        } else {
          bmForm.password = ''
        }
      }
    } else {
      bmForm.password = safeDecodePassword(bm?.password as string || '')
    }
    bmForm._pwUnread = isEncryptedPw && !bmForm.password

    bmForm.aiSuggestCatId = null
    bmForm.aiSuggestAttrIds = []
    bmForm.aiApplied = false
    bmForm._fetchTimer = null
    bmForm.isAiFetching = false
    bmForm.aiFetchedSuccess = false
    bmForm.aiRefined = false
    bmForm.candidateUsernames = []
    bmForm._autoTitle = ''
    bmForm._shareTitleUrl = ''
    bmForm._pageNotes = null
    bmForm.titleUnknown = false
    bmForm._autoNotes = ''
    bmForm._autoIcon = ''
    bmForm._autoAttrIds = []
    bmForm._autoCategoryId = ''
    bmForm._autoParentId = null
    bmForm._aiOrigin = null
    bmForm._userEditedTitle = !!editId
    bmForm._userEditedNotes = !!editId
    bmForm._userEditedAttrs = !!editId
    bmForm._userEditedCategory = !!editId
    bmForm._userEditedParent = !!editId || !!bmForm.parentId
    bmForm._requireEncryption = false
    bmForm._confirmedKey = ''
    bmForm._revealNotes = 0

    ui.editingId = editId || null
    ui.lastFocusedEl = document.activeElement as HTMLElement
    pushNavState()
    ui.modals.bookmark = true
    bmForm.isOpen = true
    loadBookmarkAssist().catch(() => { /* 用到时会再试；分包失效由 chunkLoadRecovery 处理 */ })
  } finally { _opening = false }
}

/** 从提示里打开刚存的 / 已有的书签：换过账号或空间、书签没了、正在填别的表单时都不打开 */
export function openSaved(id: string, here: () => boolean = () => true): void {
  const bm = here() ? useDataStore().bookmarkMap[id] : undefined
  if (!bm || bm.deletedAt) toast(t('msg.savedGone'), false)
  else if (bmForm.isOpen) toast(t('msg.finishFormFirst'), false)
  else void openBmModal(id)
}

/**
 * 写进本机存储后才算存好（done）；没写进去就如实说并给「重试」。重试只重新写盘，书签已在列表里，不会再建一条。
 * 返回这一次写成了没有。
 */
async function afterSaved(done: () => void, here = pinPlace()): Promise<boolean> {
  const ok = await saveAppData() !== false
  if (!here()) return ok
  if (ok) done()
  else toastWithAction(t('msg.savedNotPersisted'), t('common.retry'), () => { if (here()) void afterSaved(done, here) })
  return ok
}

/** 首页引导里的「重试」 */
export function retrySave(): Promise<boolean> {
  return afterSaved(() => {
    useToastStore().dismissUndo() // 收起还在屏上的失败提示
    toast(t('msg.retrySaved'))
  })
}

/** 落盘并提示：存到哪，可「修改」「撤回」。onSaved：真正写进本机后调用（含重试成功） */
export function persistAndAnnounce(bm: Bookmark, undo: () => void, here: () => boolean, onSaved?: () => void): Promise<boolean> {
  return afterSaved(() => {
    onSaved?.()
    // 重试前已被删掉的不再说「已保存」
    if (useDataStore().bookmarkMap[bm.id]?.deletedAt) return
    toastWithUndo(savedMessage(bm.categoryId), undo, undefined, { label: t('msg.editSaved'), run: () => openSaved(bm.id, here) })
  }, here)
}

/** 弹窗开着时才解锁（打开时取消过解锁）：把没解出来的密码补进框里；用户已输入新密码则不动 */
export async function loadUnreadPassword(): Promise<void> {
  const id = bmForm.id
  const key = useE2EStore().cryptoKey as CryptoKey | null
  if (!bmForm._pwUnread || !key) return
  const pw = await decryptPasswordWithKey(useDataStore().bookmarkMap[id]?.password, key)
  if (!pw || !bmForm.isOpen || bmForm.id !== id || !bmForm._pwUnread) return
  bmForm._pwUnread = false
  if (!bmForm.password) bmForm.password = pw
}

export function closeBmModal() {
  bmForm.isOpen = false
  bmForm.addToGroupMode = false
  bmForm._confirmedKey = ''
  // S15：关闭弹窗时清除明文密码，缩短解密后明文在内存中的暴露窗口
  bmForm.password = ''
  if (bmForm._fetchTimer) { clearTimeout(bmForm._fetchTimer); bmForm._fetchTimer = null }
  const ui = useUIStore()
  ui.modals.bookmark = false
  ui.editingId = null
  if (ui.lastFocusedEl) {
    try { ui.lastFocusedEl.focus() } catch { /* 元素可能已卸载 */ }
    ui.lastFocusedEl = null
  }
}

/** A2-004：在途保存锁，防双击产生重复书签 */
let _bmSaving = false
export function isBmSaving(): boolean { return _bmSaving }

/** 已有同一页时问用户：仍然保存 / 打开已有的 / 返回修改（null） */
export async function askSamePage(bm: Bookmark, canView = true): Promise<'keep' | 'view' | null> {
  const url = displayText(bm.url)
  const choice = await showChoice(
    t('msg.samePageFound', { title: displayText(bm.title) || t('common.unnamed'), url: url.length > 80 ? url.slice(0, 80) + '…' : url, where: savedWhere(bm) }),
    [
      { id: 'keep', label: t('msg.saveAnyway'), description: t('msg.saveAnywayDesc') },
      ...(canView ? [{ id: 'view', label: t('msg.samePageView'), description: t('msg.samePageViewDesc') }] : []),
    ],
    t('msg.samePageBack'),
  )
  return choice === 'keep' || choice === 'view' ? choice : null
}

/** 编辑时把网址改成了别的书签的同一页：先问。没改到别的页面不打扰 */
export async function confirmUrlEdit(id: string, url: string): Promise<boolean> {
  if (samePageKey(useDataStore().bookmarkMap[id]?.url) === samePageKey(url)) return true
  const { exact } = findDuplicateBookmarks(url, [id], undefined, true)
  return !exact || await askSamePage(exact, false) === 'keep'
}

/** 新建前查重；返回 false 表示这次不保存 */
async function confirmNewUrl(url: string): Promise<boolean> {
  const key = samePageKey(url)
  // 已经为这个网址做过决定（解锁后重试、保存失败再点）：不重复问
  if (bmForm._confirmedKey === key) return true
  // 添加子书签时，排除父书签及其祖先（避免父书签被误判为"后缀变体"）
  let { exact, suffix } = findDuplicateBookmarks(url, undefined, bmForm.parentId || undefined)
  let asked = false

  // 后缀变体：仅在无明确 parentId（全局新建顶级书签）时弹窗让用户选择。
  // 若用户通过卡片或详情进入明确指定了 parentId，用户意图 100% 明确（为该卡片添加子项），
  // 绝不弹窗询问或把兄弟子书签推选为父级。
  if (!exact && suffix && !bmForm.parentId) {
    const action = await showSuffixVariantDialog(suffix, url)
    if (action === 'cancel') {
      closeBmModal()
      return false
    }
    // 成为已有书签的子书签；'sibling' 时保持顶级
    if (action === 'child') bmForm.parentId = suffix.id
    asked = true
    // 弹窗开着时同一页可能已从别处同步进来，再查一次
    exact = findDuplicateBookmarks(url, undefined, bmForm.parentId || undefined, true).exact
  }

  if (exact) {
    const choice = await askSamePage(exact)
    if (choice === 'view') {
      // 询问期间可能已在别的设备上删掉：留在原来的表单里
      const live = useDataStore().bookmarkMap[exact.id]
      if (!live || live.deletedAt) toast(t('msg.savedGone'), false)
      else await openBmModal(exact.id)
    }
    if (choice !== 'keep') return false
    asked = true
  }
  if (asked) bmForm._confirmedKey = key
  return true
}

export async function saveBm() {
  // A2-004：在途直接 return（解锁递归走同一锁，勿在 await 解锁前 release）
  if (_bmSaving) return
  _bmSaving = true
  try {
    const ds = useDataStore()
    const url = fixUrl(bmForm.url)
    if (!url) { toast(t('modal.childBm.needUrl'), false); return }

    if (!bmForm.id && !await confirmNewUrl(url)) return

    const title = bmForm.title.trim() || domain(url)

    // 密码处理：
    // - E2E 已启用且已解锁 → AES-256-GCM 加密
    // - E2E 已启用但未解锁 且 密码非空 → S6 阻断：禁止走 btoa(明文) 降级，提示先解锁
    // - E2E 未启用 → base64（旧版兼容，明文非 E2E 场景的预期形态）
    let storedPassword: string | EncryptedPassword = ''
    if (bmForm.password) {
      const e2eStore = useE2EStore()
      if (e2eStore.isUnlocked && e2eStore.cryptoKey) {
        // S6：encrypt 已严格保证输出为 salt.iv.data 三段；这里与之对齐，做契约校验。
        try {
          const raw = await encrypt(bmForm.password, e2eStore.cryptoKey as CryptoKey)
          const parts = raw.split('.')
          if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
            toast(t('modal.childBm.encryptFail'), false)
            return
          }
          storedPassword = { encrypted: true, salt: parts[0], iv: parts[1], data: parts[2] }
          // 密码没改就沿用原密文：每次加密结果都不同，会被当成改过密码而与他端误报冲突
          const old = bmForm.id ? ds.bookmarkMap[bmForm.id]?.password : ''
          if (old && typeof old === 'object'
            && await decryptPasswordWithKey(old, e2eStore.cryptoKey as CryptoKey) === bmForm.password) storedPassword = old
        } catch {
          toast(t('modal.childBm.encryptFailHint'), false)
          return
        }
      } else if (e2eStore.isE2EEnabled) {
        // P1：按需解锁 — 不再提示「请先解锁 E2E」，改为自动弹锁 + 等待解锁后继续保存
        // 临时释放锁，否则解锁后递归 saveBm 会直接 return
        _bmSaving = false
        const unlocked = await new Promise<boolean>(resolve => {
          e2eStore.pendingUnlock.push(resolve)
        })
        if (!unlocked) {
          toast(t('modal.childBm.saveCancelled'), false)
          return
        }
        // 解锁后重试加密（递归调用自身，解锁后 isUnlocked=true 走上一分支）
        await saveBm()
        return
      } else if (bmForm._requireEncryption) {
        // 扩展「保存网站密码」写入的密码：E2E 未启用（或保存前被关掉）时一律拒存，绝不降级为 base64
        toast(t('extPanel.credNeedE2E'), false)
        return
      } else {
        // E2E 未启用：旧版兼容的 base64（非加密场景的预期形态）
        storedPassword = safeBtoa(bmForm.password)
      }
    }

    const data: Partial<Bookmark> = {
      title, url,
      username: bmForm.username.trim(),
      password: storedPassword,
      notes: bmForm.notes.trim(),
      icon: bmForm.icon.trim(),
      iconDark: bmForm.iconDark.trim() || undefined,
      categoryId: (bmForm.categoryId && (!ds.categoryMap || (ds.categoryMap[bmForm.categoryId] && !ds.categoryMap[bmForm.categoryId].deletedAt))) ? bmForm.categoryId : CAT_UNCATEGORIZED,
      parentId: (bmForm.parentId && (!ds.bookmarkMap || (ds.bookmarkMap[bmForm.parentId] && !ds.bookmarkMap[bmForm.parentId].deletedAt)) && bmForm.parentId !== bmForm.id) ? bmForm.parentId : null,
      attributes: { ...bmForm.attributes },
    }

    if (bmForm.id) {
      // E2E 密文保护：原书签含加密字段（未解锁 / 解不开保留的密文）时禁止保存——否则
      // 编辑框里 displayText 过滤成的空值会覆盖原密文，并经 saveAppData/push 回写云端
      // 覆盖明文，造成不可逆丢失。须先解锁（decryptStoreItems 解回明文）再编辑。
      const orig = ds.bookmarkMap[bmForm.id]
      const isOrigPasswordEncrypted = Boolean(
        (orig?.password && typeof orig.password === 'object' && (orig.password as EncryptedPassword).encrypted) ||
        (typeof orig?.password === 'string' && isThreePartCipher(orig.password))
      )
      const hasCipher = orig && (
        [orig.url, orig.title, orig.notes, orig.username].some(f => typeof f === 'string' && f && isThreePartCipher(f)) ||
        (isOrigPasswordEncrypted && !useE2EStore().isUnlocked)
      )
      if (hasCipher) {
        toast(t('modal.childBm.encryptedBlocked'), false)
        return
      }
      if (!await confirmUrlEdit(bmForm.id, url)) return
      if (orig && !bmForm.password && (bmForm._pwUnread || await isUnreadablePassword(orig.password, useE2EStore().cryptoKey as CryptoKey))) data.password = orig.password
      ds.updateBookmark(bmForm.id, data)
      toast(t('msg.bookmarkUpdated'))
    } else {
      const newBm = { ...data, ...bookmarkDefaults(ds.nextBookmarkOrder()) } as Bookmark
      if (ds.addBookmark(newBm) === false) return
      const ui = useUIStore()
      const addedToNote = !!ui.saveToGroup
      if (ui.saveToGroup) {
        const targetGid = ui.saveToGroup
        ui.saveToGroup = null
        const sg = ds.groupMap[targetGid]
        if (sg && sg.bookmarkIds.indexOf(newBm.id) === -1) {
          ds.updateGroup(targetGid, { bookmarkIds: [...sg.bookmarkIds, newBm.id] })
        }
      }
      // 子书签跟着上级显示，收进笔记的去向用户刚选过，都不提分类
      const done = newBm.parentId || addedToNote ? t('msg.bookmarkAdded') : savedMessage(newBm.categoryId)
      // 不等写完就关弹窗，只是写进去了才说「已保存」
      void afterSaved(() => toast(done))
    }
    if (bmForm.id) saveAppData()
    // 学习用户对 AI 结果的修正（标题 / 备注 / 分类）：只对比 AI 实际填入过的字段
    if (bmForm._aiOrigin) {
      // _aiOrigin 只会在 AI 结果填入后存在，此时预填能力必已加载
      _assist?.recordAiOutcome({
        url,
        ai: bmForm._aiOrigin,
        saved: { title: data.title, notes: data.notes, category: data.categoryId },
      })
      bmForm._aiOrigin = null
    }
    closeBmModal()
  } finally {
    _bmSaving = false
  }
}

export function addSub(parentId: string) {
  useUIStore().saveToGroup = null
  const ds = useDataStore()
  const parent = parentId ? ds.bookmarkMap[parentId] : null
  openBmModal()
  bmForm.parentId = parentId
  bmForm._userEditedParent = true
  bmForm.categoryId = parent?.categoryId || ''
  bmForm._userEditedCategory = !!parent?.categoryId
  bmForm.username = ''
  bmForm.password = ''
  bmForm.icon = ''
  bmForm.clearIconVisible = false
  bmForm.iconPreviewVisible = false
  bmForm._autoTitle = ''
  bmForm._autoNotes = ''
  bmForm._autoIcon = ''
  bmForm._userEditedTitle = false
  bmForm._userEditedNotes = false
}

export function previewLogo() {
  const url = bmForm.url
  const fixed = url.startsWith('http') ? url : 'https://' + url
  if (url && url.length > 3) {
    bmForm.logoPreviewVisible = true
    bmForm.logoPreviewUrl = favicon(fixed)
    bmForm.logoPreviewText = domain(fixed)
  } else {
    bmForm.logoPreviewVisible = false
  }
}

/**
 * 快速收藏：从 URL 自动填充标题、图标、分类建议、属性建议
 * URL 输入防抖后自动调用
 */
export function autoFetchFromUrl() {
  if (bmForm._fetchTimer) { clearTimeout(bmForm._fetchTimer); bmForm._fetchTimer = null }
  // 粘贴的是 App 分享文字（「【标题】 https://…」）：只留网址，标题直接用文字里的
  const shared = parseSharedLink(bmForm.url)
  if (shared) {
    bmForm.url = shared.url
    if (shared.title && (!bmForm.title.trim() || (!bmForm._userEditedTitle && bmForm.title === bmForm._autoTitle))) {
      bmForm.title = shared.title
      bmForm._autoTitle = shared.title
      bmForm._shareTitleUrl = shared.url
    }
  }
  const raw = bmForm.url.trim()
  bmForm.titleUnknown = false

  // 1. 如果用户清空了网址或删减到无效长度（<4），且当前标题/备注是之前自动生成的，顺畅同步清空
  if (!raw || raw.length < 4) {
    if (!bmForm._userEditedTitle && (bmForm.title === bmForm._autoTitle || !bmForm._autoTitle)) {
      bmForm.title = ''
      bmForm._autoTitle = ''
    }
    if (!bmForm._userEditedNotes && (bmForm.notes === bmForm._autoNotes || !bmForm._autoNotes)) {
      bmForm.notes = ''
      bmForm._autoNotes = ''
    }
    if (bmForm.icon === bmForm._autoIcon) {
      bmForm.icon = ''
      bmForm._autoIcon = ''
      bmForm.iconPreviewVisible = false
    }
    if (!bmForm._userEditedAttrs && bmForm._autoAttrIds && bmForm._autoAttrIds.length > 0) {
      for (const aid of bmForm._autoAttrIds) {
        delete bmForm.attributes[aid]
      }
      bmForm._autoAttrIds = []
    }
    if (!bmForm._userEditedCategory) {
      const ui = useUIStore()
      bmForm.categoryId = ui.curCat === CAT_ALL ? CAT_UNCATEGORIZED : ui.curCat
      bmForm._autoCategoryId = ''
    }
    if (!bmForm._userEditedParent && bmForm.parentId === bmForm._autoParentId) {
      bmForm.parentId = null
      bmForm._autoParentId = null
      bmForm._aiOrigin = null
    }
    bmForm.aiSuggestCatId = null
    bmForm.aiSuggestAttrIds = []
    bmForm.logoPreviewVisible = false
    return
  }

  // 2. 纯数字（如 4399、8080）绝对不作为有效域名触发解析，防止被浏览器 DWORD 解析为 0.0.17.47
  if (/^\d+$/.test(raw)) {
    return
  }

  bmForm._fetchTimer = setTimeout(() => {
    if (_assist) { _applyPrefill(raw, _assist); return }
    void loadBookmarkAssist().then((assist) => {
      // 加载期间弹窗已关或网址又改了：放弃，由新一轮防抖处理
      if (bmForm.isOpen && bmForm.url.trim() === raw) _applyPrefill(raw, assist)
    }).catch(() => { /* 预填是锦上添花，失败不影响手动填写 */ })
  }, 500)
}

function _applyPrefill(raw: string, assist: BookmarkAssist): void {
  const url = fixUrl(raw)
  const dm = domain(url)
  const ds = useDataStore()
  const ui = useUIStore()

  // 智能预填（仅当智能提取与填充开关开启时，精选站点知识库、路径语义化提取、同域名偏好继承、中英文地道匹配）
  const prefill = ui.smartFillEnabled
    ? assist.getSmartPrefill(url, ds.bookmarks, ds.categories, ds.customAttributes)
    : { title: '', notes: '', categoryId: null, suggestedAttrIds: [], suggestedUsername: '', candidateUsernames: [], confidence: 'fallback' as const }

  // 内容页只认得出平台时不填标题：存几条同平台内容会全叫一个名字
  const titleUnknown = 'genericTitle' in prefill && !!prefill.genericTitle
  const candidateTitle = titleUnknown ? '' : prefill.title || (dm.replace(/^www\./, '').split('.')[0]
    .charAt(0).toUpperCase() + dm.replace(/^www\./, '').split('.')[0].slice(1))

  // 标题：如果当前标题为空，或者当前标题是由上一次自动预填生成且用户未手动修改过，则顺畅替换为新网址标题
  const canUpdateTitle = !bmForm.title.trim() || (!bmForm._userEditedTitle && bmForm.title === bmForm._autoTitle)
  if (canUpdateTitle && bmForm._shareTitleUrl !== url) {
    bmForm.title = candidateTitle
    bmForm._autoTitle = candidateTitle
    bmForm.titleUnknown = titleUnknown
  }

  // 简介与备注：如果当前备注为空，或者是由上一次自动预填生成且用户未手动修改过，则顺畅替换为新网址备注
  const canUpdateNotes = !bmForm.notes.trim() || (!bmForm._userEditedNotes && bmForm.notes === bmForm._autoNotes)
  if (canUpdateNotes) {
    const pageNotes = ui.smartFillEnabled && bmForm._pageNotes?.url === url ? bmForm._pageNotes.text : ''
    bmForm.notes = prefill.notes || pageNotes
    bmForm._autoNotes = bmForm.notes
  }
  if (prefill.confidence === 'high' && !titleUnknown && prefill.title && prefill.notes) {
    bmForm.aiFetchedSuccess = true
  }

  // 常用账号继承：仅在新建且账号为空时自动填入同域名历史账号
  bmForm.candidateUsernames = prefill.candidateUsernames || []
  if (!bmForm.isEdit && !bmForm.username.trim() && prefill.suggestedUsername) {
    bmForm.username = prefill.suggestedUsername
  }

  // 图标：如果未手动指定自定义图标，或与上一自动图标一致，则更新为新图标
  if (!bmForm.icon || bmForm.icon === bmForm._autoIcon) {
    bmForm.icon = favicon(url)
    bmForm._autoIcon = bmForm.icon
    bmForm.iconPreviewVisible = true
    bmForm.iconPreviewUrl = bmForm.icon
    bmForm.clearIconVisible = true
  }

  // Logo 预览
  previewLogo()

  // 智能识别父级书签（新建模式且用户未手动指派父级）
  if (!bmForm.isEdit && !bmForm._userEditedParent) {
    const bestParent = findBestParentBookmark(url, ds.bookmarks, bmForm.id)
    if (bestParent) {
      bmForm.parentId = bestParent.id
      bmForm._autoParentId = bestParent.id

      // 子书签自动继承父书签的分类（用户未手动指派分类时）
      if (!bmForm._userEditedCategory && (!bmForm.categoryId || bmForm.categoryId === CAT_UNCATEGORIZED || bmForm.categoryId === bmForm._autoCategoryId)) {
        if (bestParent.categoryId && bestParent.categoryId !== CAT_UNCATEGORIZED) {
          bmForm.categoryId = bestParent.categoryId
          bmForm._autoCategoryId = bestParent.categoryId
        }
      }
    } else if (bmForm.parentId === bmForm._autoParentId) {
      bmForm.parentId = null
      bmForm._autoParentId = null
      bmForm._aiOrigin = null
    }
  }

  // AI 分类 + 属性建议与真智能预填（仅新建模式）
  if (!bmForm.isEdit && !bmForm.aiApplied) {
    const ruleCatId = assist.suggestCategory(url, bmForm.title, ds.categories)
    const catId = prefill.categoryId || ruleCatId
    if (catId) {
      // 智能选择分类：若当前未手动指派分类，且处于未分类或先前由AI预选的分类
      const canAutoSelectCat = !bmForm._userEditedCategory && (
        !bmForm.categoryId ||
        bmForm.categoryId === CAT_UNCATEGORIZED ||
        bmForm.categoryId === bmForm._autoCategoryId
      )
      if (canAutoSelectCat) {
        bmForm.categoryId = catId
        bmForm._autoCategoryId = catId
        bmForm.aiSuggestCatId = catId
      }
    }
    const attrIds = assist.suggestAttributes(url, bmForm.title, ds.customAttributes)
    const mergedAttrs = [...new Set([...attrIds, ...prefill.suggestedAttrIds])]
    if (mergedAttrs.length) {
      bmForm.aiSuggestAttrIds = mergedAttrs.filter(id => !bmForm.attributes[id])
    }

    // 属性标签真智能预填：用户未手动更改属性时，直接自动勾选匹配到的属性
    if (!bmForm._userEditedAttrs) {
      if (bmForm._autoAttrIds && bmForm._autoAttrIds.length > 0) {
        for (const aid of bmForm._autoAttrIds) {
          delete bmForm.attributes[aid]
        }
      }
      const newAutoAttrs: string[] = []
      for (const aid of mergedAttrs) {
        bmForm.attributes[aid] = true
        newAutoAttrs.push(aid)
      }
      bmForm._autoAttrIds = newAutoAttrs
    }
  }

  // 自动异步发起 Layer 2 真实网页内容与元数据提取（无需用户手动点击）
  // 访客除外：读网页的两个接口都只对登录用户开放，必然 401，白等几秒还白发一次网址
  const auth = useAuthStore()
  if (ui.smartFillEnabled && !bmForm.isEdit && (auth.isLoggedIn || auth.isRestoring)) {
    triggerAiFetch(url, false)
  }
}

let _aiFetchSeq = 0
/**
 * 本次会话里 AI 提炼过的网址结果：同一网址再触发（改回原网址、关掉弹窗重开、再点「AI 补全」）
 * 直接复用，不再扣 AI 次数。只缓存真正用了 AI 的结果；最多保留 50 条。
 */
const _aiResultCache = new Map<string, SmartIntakeResult>()
const AI_RESULT_CACHE_MAX = 50
function _cacheAiResult(url: string, res: SmartIntakeResult): void {
  _aiResultCache.delete(url)
  _aiResultCache.set(url, res)
  if (_aiResultCache.size > AI_RESULT_CACHE_MAX) {
    const oldest = _aiResultCache.keys().next().value
    if (oldest !== undefined) _aiResultCache.delete(oldest)
  }
}
/** 测试用：清空 AI 结果缓存 */
export function _resetAiResultCacheForTest(): void {
  _aiResultCache.clear()
}
/** 自动预填遇到试用用完时只提示一次（每次会话），避免每收藏一次就弹一次 */
let _trialExhaustedNotified = false

/** 服务端未放行 AI 时的统一处理：同步本地试用镜像，并按触发方式给出提示 */
function _handleAiGate(gate: string | null | undefined, isManual: boolean): void {
  if (!gate) return
  const ent = useEntitlement()
  if (gate === 'ai_trial_exhausted') {
    ent.markAiTrialExhausted()
    if (isManual || !_trialExhaustedNotified) {
      _trialExhaustedNotified = true
      toast(t('modal.bookmark.aiTrialExhausted'), false)
      if (isManual) useUIStore().openPurchase()
    }
  } else if (gate === 'account_banned' && isManual) {
    toast(t('modal.bookmark.aiAccountBanned'), false)
  } else if (gate === 'login_required' && isManual) {
    toast(t('modal.bookmark.aiLoginRequired'), false)
  } else if (gate === 'daily_exhausted' && isManual) {
    toast(t('modal.bookmark.aiDailyExhausted'), false)
  } else if (gate === 'monthly_exhausted' && isManual) {
    toast(t('modal.bookmark.aiMonthlyExhausted'), false)
  }
}
export async function triggerAiFetch(targetUrl?: string, isManual = false) {
  const raw = targetUrl || bmForm.url.trim()
  if (!raw || raw.length < 4) return
  const url = fixUrl(raw)
  if (!url.startsWith('http') || isPrivateUrl(url)) {
    if (isManual) toast(t('modal.bookmark.aiFetchFail'), false)
    return
  }

  const ds = useDataStore()
  const ui = useUIStore()
  if (!ui.smartFillEnabled) {
    if (isManual) toast(t('modal.bookmark.smartFillDisabledHint'), false)
    return
  }

  // AI 总开关关闭（隐私政策）：不得发起任何 AI 网络请求；手动触发给出明确提示，自动触发静默返回
  if (isManual && isPrivateAiBlocked() && !await (await import('../../lib/ai/privateAi.js')).ensurePrivateAi()) return
  if (!isAiEnabled()) {
    if (isManual) toast(t('settings.aiDisabledTip'), false)
    return
  }

  // 2026-11-21：不再在前端按次数拦截——网页原标题 / 描述的读取是免费能力，AI 提炼是否放行
  // 由服务端 consume_ai_access 裁决（PRO 不限次 / 免费终身试用）；结果里的 ai / aiGate 告诉我们实际情况。
  // 2026-11-29：自动预填只有 PRO 才调 AI（每月次数充足）；免费 / 未登录 / 额度未知时只读网页（noAi，不扣次数），
  // AI 提炼要用户点「AI 补全」（按钮上显示剩余试用次数）才发生，避免终身试用被悄悄用掉。
  const ent = useEntitlement()
  const useAi = isManual || ent.aiQuotaView.value.kind === 'pro'

  const curSeq = ++_aiFetchSeq
  bmForm.isAiFetching = true
  bmForm.aiFetchedSuccess = false
  bmForm.aiRefined = false

  try {
    const assist = _assist ?? await loadBookmarkAssist()
    const cached = _aiResultCache.get(url)
    let res: SmartIntakeResult
    if (cached) {
      res = { ...cached, aiGate: null }
    } else {
      // 风格样本：用户自己写过的备注（排除正在编辑的这条，它的备注正要被重填）
      const habits = useAi
        ? assist.buildIntakeHabits(ds.bookmarks.filter((b) => b.id !== bmForm.id), ds.categories)
        : {}
      res = await assist.fetchUrlMetadataAsync(url, ds.categories, ds.customAttributes, { ...habits, noAi: !useAi })
      if (res.success && res.ai === 'used') {
        _cacheAiResult(url, res)
        // 扣了 1 次：本地镜像先减，再以服务端为准刷新（AI 助手额度标签、设置面板随之更新）
        ent.consumeAiEnrichQuota()
        refreshAiAccessSoon()
      }
    }
    if (curSeq !== _aiFetchSeq || !bmForm.isOpen || fixUrl(bmForm.url.trim()) !== url) {
      return
    }

    _handleAiGate(res.aiGate, isManual)

    if (res.success) {
      const aiUsed = res.ai === 'used'
      bmForm.aiRefined = aiUsed
      if (aiUsed) {
        // 记下 AI 给的备注：用户若原样保存，之后不会被当成「用户自己的写法」反过来教 AI
        rememberAiSuggestion(res.notes)
      }
      const aiOrigin: NonNullable<typeof bmForm._aiOrigin> = {}
      bmForm.aiFetchedSuccess = true
      // 真实标题：仅在用户未手动修改过标题时平滑填入
      // 分享文字里的标题比网页标题更准（短链常只读到平台首页），用户主动点「AI 补全」时才替换
      if (res.title && (isManual || bmForm._shareTitleUrl !== url) && (!bmForm._userEditedTitle || !bmForm.title.trim() || bmForm.title === bmForm._autoTitle)) {
        bmForm.title = res.title
        bmForm._autoTitle = res.title
        if (aiUsed) aiOrigin.title = res.title
      }
      // 真实简介：仅在用户未手动修改过备注时平滑填入真实网页 Description / 摘要
      if (res.notes && (!bmForm._userEditedNotes || !bmForm.notes.trim() || bmForm.notes === bmForm._autoNotes)) {
        bmForm.notes = res.notes
        bmForm._autoNotes = res.notes
        if (aiUsed) aiOrigin.notes = res.notes
      }

      // 分类在下方填入后也写进同一对象（保存时读取，无需响应式）
      bmForm._aiOrigin = aiOrigin
      // 用户上次把同一网站改到的分类优先于 AI 建议（学到的习惯，本地直用）
      const learnedCat = assist.correctedCategoryFor(url, ds.categories)
      const suggestedCat = learnedCat || res.categoryId
      if (!bmForm.isEdit && !bmForm.aiApplied) {
        if (suggestedCat) {
          const canAutoSelectCat = !bmForm._userEditedCategory && (
            !bmForm.categoryId ||
            bmForm.categoryId === CAT_UNCATEGORIZED ||
            bmForm.categoryId === bmForm._autoCategoryId
          )
          if (canAutoSelectCat) {
            bmForm.categoryId = suggestedCat
            bmForm._autoCategoryId = suggestedCat
            bmForm.aiSuggestCatId = suggestedCat
            if (aiUsed || learnedCat) aiOrigin.category = suggestedCat
          }
        }
        if (res.suggestedAttrIds && res.suggestedAttrIds.length > 0) {
          const merged = [...new Set([...bmForm.aiSuggestAttrIds, ...res.suggestedAttrIds])]
          bmForm.aiSuggestAttrIds = merged.filter((id) => !bmForm.attributes[id])

          // 属性标签真智能预填更新
          if (!bmForm._userEditedAttrs) {
            if (bmForm._autoAttrIds && bmForm._autoAttrIds.length > 0) {
              for (const aid of bmForm._autoAttrIds) {
                delete bmForm.attributes[aid]
              }
            }
            const newAutoAttrs: string[] = []
            for (const aid of merged) {
              bmForm.attributes[aid] = true
              newAutoAttrs.push(aid)
            }
            bmForm._autoAttrIds = newAutoAttrs
          }
        }
      }
      if (isManual) {
        toast(t('modal.bookmark.aiFetchSuccess'), true)
      }
    } else if (isManual) {
      toast(t('modal.bookmark.aiFetchFail'), false)
    }
  } catch {
    if (isManual) toast(t('modal.bookmark.aiFetchFail'), false)
  } finally {
    if (curSeq === _aiFetchSeq) {
      bmForm.isAiFetching = false
    }
  }
}

/** 应用 AI 建议的分类 */
export function applyAiCategory() {
  if (bmForm.aiSuggestCatId) {
    bmForm.categoryId = bmForm.aiSuggestCatId
    bmForm.aiSuggestCatId = null
    bmForm._userEditedCategory = true
    bmForm.aiApplied = true
  }
}

/** 应用 AI 建议的属性 */
export function applyAiAttributes() {
  for (const id of bmForm.aiSuggestAttrIds) {
    bmForm.attributes[id] = true
  }
  bmForm.aiSuggestAttrIds = []
  bmForm.aiApplied = true
}

/** 忽略所有 AI 建议 */
export function dismissAiSuggestions() {
  bmForm.aiSuggestCatId = null
  bmForm.aiSuggestAttrIds = []
  bmForm.aiApplied = true
}

export function previewIconUrl() { previewIconUrlBase(bmForm) }

export function clearIcon() { clearIconBase(bmForm) }

/** Collect all sub-bookmark IDs recursively */
function collectSubIds(id: string): string[] {
  const ds = useDataStore()
  const cm = ds.childrenMap
  return collectDescendantIds(
    pid => (cm && Object.keys(cm).length > 0 ? cm[pid] : ds.bookmarks.filter(b => b.parentId === pid && !b.deletedAt)),
    id,
  )
}

export async function deleteBookmarkWithUndo(id: string, skipConfirm?: boolean) {
  const ds = useDataStore()
  const bm = ds.bookmarkMap[id]
  if (!bm) return
  const doDelete = () => {
    // 仅 deleteBookmark：它会从组 bookmarkIds 剔除并写入 _deletedGroupMemberships。
    // 旧实现先 updateGroup 剔组再 delete，导致 memberships 记空，回收站恢复丢组关系（RE-5/DATA-1）。
    // 与 batchDelete 对齐：undo / 回收站统一走 restoreBookmark。
    const ids = collectSubIds(id)
    if (bmForm.isOpen && (bmForm.id === id || ids.includes(bmForm.id))) {
      closeBmModal()
    }
    ids.forEach(bid => ds.deleteBookmark(bid))
    debouncedSaveAppData()
    toastWithUndo(t('msg.bookmarkDeleted'), () => {
      ids.forEach(bid => ds.restoreBookmark(bid))
      debouncedSaveAppData()
      toast(t('deadlinks.restored'))
    })
  }
  if (skipConfirm) doDelete()
  else if (await showConfirm(t('msg.confirmDeleteBookmark', { title: bm.title || t('common.unnamed') }), true)) doDelete()
}

/**
 * 静默保存书签（扩展/分享目标传入），保存后显示带撤销按钮的 toast。
 * 不打开编辑弹窗，实现一键保存。
 * 调用方须 await whenDataReady() 后再调用（E1-001/E1-002）；未 hydrate 时拒绝写入，
 * 避免空 store 快照覆盖 IDB 或随后被 load 整表冲掉。
 */
export function saveFromExtension(url: string, title?: string, notes?: string, force = false, onSaved?: () => void): boolean {
  if (!isDataHydrated()) {
    console.warn('[LinkVault] saveFromExtension 在 dataReady 前被调用，已拒绝')
    toast(t('msg.dataNotReady'), false)
    return false
  }
  const ds = useDataStore()
  const safeUrl = fixUrl(url)
  if (!safeUrl) {
    toast(t('msg.cannotSaveLink'), false)
    return false
  }

  const exact = force ? null : findDuplicateBookmarks(safeUrl, undefined, undefined, true).exact
  if (exact) {
    const here = pinPlace()
    toastWithAction(t('msg.urlExistsBookmark', { title: displayText(exact.title) || t('common.unnamed') }), t('msg.saveAnyway'),
      () => { if (here()) saveFromExtension(url, title, notes, true, onSaved); else toast(t('msg.savedGone'), false) },
      undefined, { label: t('msg.viewSaved'), run: () => openSaved(exact.id, here), detail: savedWhere(exact) })
    return false
  }

  const dm = domain(safeUrl)
  const newBm: Bookmark = {
    ...bookmarkDefaults(ds.nextBookmarkOrder()),
    title: (title || dm).trim() || dm,
    url: safeUrl,
    username: '',
    password: '',
    notes: notes || '',
    icon: favicon(safeUrl),
    categoryId: CAT_UNCATEGORIZED,
    parentId: null,
    attributes: {},
  }

  if (ds.addBookmark(newBm) === false) return false
  void persistAndAnnounce(newBm, undoSave(newBm.id).run, pinPlace(), onSaved)

  return true
}

/**
 * 显示后缀变体URL的选择弹窗
 * 让用户选择：成为已有书签的子书签、作为顶级书签添加、或取消
 */
async function showSuffixVariantDialog(existingBookmark: Bookmark, newUrl: string): Promise<'child' | 'sibling' | 'cancel'> {
  const existingTitle = existingBookmark.title || t('common.unnamed')
  const existingDomain = domain(existingBookmark.url)
  const newDomain = domain(newUrl)

  // 构建选项
  const options = [
    {
      id: 'child',
      label: t('msg.dupeChildLabel', { title: existingTitle }),
      description: t('msg.dupeChildDesc'),
    },
    {
      id: 'sibling',
      label: t('msg.dupeSiblingLabel'),
      description: t('msg.dupeSiblingDesc'),
    },
  ]

  // 构建消息
  let message = t('msg.dupeFound', { title: existingTitle })
  if (existingDomain === newDomain) {
    message += t('msg.dupeSameDomain')
  } else {
    message += t('msg.dupeSimilar')
  }
  message += t('msg.dupeHowProceed')

  const result = await showChoice(message, options, t('common.cancel'))

  if (result === 'child') return 'child'
  if (result === 'sibling') return 'sibling'
  return 'cancel'
}
