/**
 * useKeyboardOps — 快捷键与导航恢复实现
 * 从 ui/keyboard-ops.js 迁移。
 */
import { useUIStore } from '../../stores/ui.js'
import { saveGroupBody } from '../domain/useGroup.js'
import { performUndo, performRedo } from '../domain/useUndo.js'
import { EditorManager } from '../../lib/editor.js'
import { closeBmModal, openBmModal } from '../domain/useBookmark.js'
import { closeGroupEdit, exitGroupFocus, closeAddBmPopover } from '../domain/useGroup.js'
import { closeCatModal, closeAttrModal, closeQuickLook, hideSettingsMenu, toggleDetailPanel } from '../ui/useUI.js'
import { toggleBatchMode, selectAllBatch, batchDelete } from '../domain/useBatch.js'
import { useToastStore } from '../../stores/toast.js'
import { useContextMenuStore } from '../../stores/contextMenu.js'
import { useAttrDropdownStore } from '../../stores/attrDropdown.js'
import { useBatchMoveStore, useMfbStore } from '../../stores/overlay.js'
import { useActionSheetStore } from '../../stores/actionSheet.js'
import { useAuthStore } from '../../stores/auth.js'
import { useE2EStore } from '../../stores/e2e.js'
import { toast } from '../../lib/toast.js'
import { t } from '../../i18n/index.js'

interface NavState {
  curCat: string
  focusedGroupId: string | null
  detailPanelOpen: boolean
  bm: boolean
  groupEdit: boolean
  cat: boolean
  attr: boolean
  quickLook?: boolean
  // 面板类叠加层：与 modal 一样支持「打开前 push、后退关」语义。
  // 原实现不含这些 → 打开 settings/trash/deadLinks/shortcutHelp/history 时未 push，
  // 用户后退无法关面板（只能点关闭按钮/Esc）。
  settings: boolean
  trash: boolean
  deadLinks: boolean
  shortcutHelp: boolean
  // E3-001：版本历史与 settings/trash 同语义
  history: boolean
  // A4-007：反馈弹窗
  feedback: boolean
}

export function captureNavState(): NavState {
  const ui = useUIStore()
  // 可选链防御：测试 mock 可能给 partial 的 panels/overlays，store 迁移期也可能缺字段。
  return {
    curCat: ui.curCat,
    focusedGroupId: ui.focusedGroupId,
    detailPanelOpen: ui.panels?.detail || false,
    bm: ui.modals?.bookmark || false,
    groupEdit: ui.modals?.groupEdit || false,
    cat: ui.modals?.category || false,
    attr: ui.modals?.attribute || false,
    settings: ui.panels?.settings || false,
    trash: ui.panels?.trash || false,
    deadLinks: ui.overlays?.deadLinks || false,
    shortcutHelp: ui.panels?.shortcutHelp || false,
    history: ui.panels?.history || false,
    feedback: ui.overlays?.feedback || false,
    quickLook: ui.modals?.quickLook || false,
  }
}

export function pushNavState() {
  history.pushState(captureNavState(), '')
}

// --- 快捷键实现 ---

export function restoreNavState(prev: NavState) {
  const ui = useUIStore()
  // pushNavState 在「打开前」调用并 snapshot「未开」态，popstate 时比对
  // 「prev.X=false 且当前已开」→ 关闭。modal 与面板叠加层用同一模式。
  const closers: Array<() => boolean> = [
    () => {
      if (ui.modals.quickLook) {
        if (ui.quickLookHistory && ui.quickLookHistory.length > 0) {
          ui.goBackQuickLook()
          return true
        }
        if (prev.quickLook !== true) {
          closeQuickLook()
          return true
        }
      }
      return false
    },
    () => { if (prev.bm !== true && ui.modals.bookmark) { closeBmModal(); return true } return false },
    () => { if (prev.groupEdit !== true && ui.modals.groupEdit) { closeGroupEdit(); return true } return false },
    () => { if (prev.cat !== true && ui.modals.category) { closeCatModal(); return true } return false },
    () => { if (prev.attr !== true && ui.modals.attribute) { closeAttrModal(); return true } return false },
    () => {
      if (prev.focusedGroupId === null && ui.focusedGroupId !== null) {
        exitGroupFocus()
        if (prev.curCat !== ui.curCat) ui.curCat = prev.curCat
        return true
      }
      return false
    },
    () => {
      // detail 面板开合是 OR 语义（panels.detail || detailCards），关闭必须两者同清，
      // 否则后退只置 panels.detail=false 而 detailCards 残留 → 面板关不掉
      if (!prev.detailPanelOpen && (ui.panels.detail || (ui.detailCards?.length ?? 0) > 0)) {
        ui.panels.detail = false
        ui.detailCards?.splice(0)
        return true
      }
      return false
    },
    // 旧实现曾有「prev.detail 开且当前关 → 重开」反向分支，与其他层只关不重开不一致，已删。
    () => {
      if (ui.panels.settings && ui.isMobile && ui.settingsMobileSubPage) {
        ui.settingsMobileSubPage = null
        return true
      }
      if (prev.settings !== true && ui.panels.settings) {
        ui.panels.settings = false
        ui.settingsMobileSubPage = null
        return true
      }
      return false
    },
    () => { if (prev.trash !== true && ui.panels.trash) { ui.panels.trash = false; return true } return false },
    () => { if (prev.deadLinks !== true && ui.overlays.deadLinks) { ui.overlays.deadLinks = false; return true } return false },
    () => { if (prev.shortcutHelp !== true && ui.panels.shortcutHelp) { ui.panels.shortcutHelp = false; return true } return false },
    () => { if (prev.history !== true && ui.panels.history) { ui.panels.history = false; return true } return false },
    () => { if (prev.feedback !== true && ui.overlays.feedback) { ui.overlays.feedback = false; return true } return false },
    () => {
      if (prev.curCat !== ui.curCat) { ui.curCat = prev.curCat; ui.focusedGroupId = null; return true }
      return false
    },
  ]
  for (const close of closers) {
    if (close()) return
  }
}

const NON_TEXT_SELECT_TYPES = new Set(['checkbox', 'radio', 'button', 'submit', 'reset'])

function isInEditableField(ae: Element | null, allowNonTextInput = true): boolean {
  if (!ae) return false
  if (ae.tagName === 'INPUT') {
    if (allowNonTextInput) return true
    return !NON_TEXT_SELECT_TYPES.has(((ae as HTMLInputElement).type || '').toLowerCase())
  }
  return ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT' || (ae as HTMLElement).isContentEditable
}

// ── 命令面板是首屏之后才下载的分包，挂载前按的 Ctrl+K 由这里记下，挂载时补开 ──
// 是否作废主要看用户有没有转去做别的（点击 / Esc / 开始在别处输入）；时间上限只兜底，
// 不能设短：弱网下这个分包实测要 20 秒左右才到。
export const PALETTE_PENDING_MS = 60_000
/** 超过这么久还没好才提示「加载中」，网速正常时不闪提示 */
export const PALETTE_HINT_MS = 400
let _paletteHintTimer: ReturnType<typeof setTimeout> | null = null
let _paletteMounted = false
let _palettePendingAt = 0
const _cancelPalettePending = () => {
  _palettePendingAt = 0
  if (_paletteHintTimer) { clearTimeout(_paletteHintTimer); _paletteHintTimer = null }
  document.removeEventListener('pointerdown', _cancelPalettePending, true)
}

/** 命令面板挂载时调用：之后按键由面板自己处理；返回是否有待补开的 Ctrl+K */
export function claimPaletteHotkey(): boolean {
  const pending = _palettePendingAt > 0 && Date.now() - _palettePendingAt <= PALETTE_PENDING_MS
  _paletteMounted = true
  _cancelPalettePending()
  return pending
}
export function releasePaletteHotkey(): void { _paletteMounted = false }

function _queuePaletteHotkey(e: KeyboardEvent): boolean {
  if (_paletteMounted) return false
  const mod = e.metaKey || e.ctrlKey
  if (_palettePendingAt && (e.key === 'Escape' || (!mod && isInEditableField(document.activeElement)))) _cancelPalettePending()
  if (!mod || e.key !== 'k') return false
  // 不拦下的话浏览器会把焦点抢到地址栏
  e.preventDefault()
  if (e.repeat) return true
  if (_palettePendingAt) { _cancelPalettePending(); return true } // 再按一次 = 关闭
  _palettePendingAt = Date.now()
  _paletteHintTimer = setTimeout(() => toast(t('cmd.loading')), PALETTE_HINT_MS)
  document.addEventListener('pointerdown', _cancelPalettePending, true)
  return true
}

export function _onGlobalKeydown(e: KeyboardEvent) {
  const ui = useUIStore()
  // 分享只读态不渲染命令面板，不接管
  if (!ui.shareMode && _queuePaletteHotkey(e)) return
  // 分享只读态：拦截写类快捷键（新建/撤销/格式等），保留 Esc 关闭与只读导航。
  // 数据层已有 mutation 守卫兜底，这里只做「写操作被拦截」的一次性提示（体验需求）。
  if (ui.shareMode) {
    const k = e.key.toLowerCase()
    const mod = e.ctrlKey || e.metaKey
    const writeKey = mod
      ? ['n', 'z', 'y', 'b', 'd', 'g', 's'].includes(k)
      : ['delete', 'backspace', 'f2'].includes(k)
    if (writeKey) {
      e.preventDefault()
      _toastShareDenied()
      return
    }
  }
  const _ae = document.activeElement
  const _gb = _ae && _ae.closest ? _ae.closest('.group-body') : null
  if (_gb && (e.ctrlKey || e.metaKey)) {
    const _kgid = _gb.getAttribute('data-gid')
    if (_kgid && !e.shiftKey && !e.altKey && e.key.toLowerCase() === 'b') {
      e.preventDefault(); EditorManager.toggleBold(_kgid); saveGroupBody(_kgid); return
    }
    if (_kgid && e.shiftKey && !e.altKey && (e.code === 'Digit1' || e.code === 'Digit2' || e.code === 'Digit3')) {
      e.preventDefault(); EditorManager.setHeading(_kgid, parseInt(e.code[5])); saveGroupBody(_kgid); return
    }
  }
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey) {
    // Ctrl+J / Cmd+J: 切换右侧 AI 助手抽屉
    if (e.key.toLowerCase() === 'j') {
      e.preventDefault()
      toggleDetailPanel()
      return
    }
    // Ctrl+N 新建书签——表单输入框/TipTap 编辑器聚焦时不拦截，否则会弹起新建书签弹窗
    // 打断当前编辑并丢失未保存内容（搜索框/BookmarkModal 表单/组 notes 编辑器均受影响）。
    // 对照同文件 Ctrl+Z/Y 的守卫（line 84-86），并补 isContentEditable 覆盖 TipTap。
    if (e.key.toLowerCase() === 'n') {
      if (!isInEditableField(document.activeElement)) { e.preventDefault(); openBmModal() }
    }
  }
  if (e.key === 'Tab') {
    // 多层弹窗时取 DOM 顺序最后一个 open mask（最上层）：只取第一个会把焦点陷阱
    // 锁在背景弹窗里，ConfirmModal 打开后焦点可逃到背景。
    const modals = document.querySelectorAll('.modal-mask.open .modal')
    const modal = modals[modals.length - 1]
    if (!modal) return
    const focusable = modal.querySelectorAll('input:not([type="hidden"]),textarea,select,button,[tabindex]:not([tabindex="-1"])')
    if (!focusable.length) return
    const first = focusable[0] as HTMLElement, last = focusable[focusable.length - 1] as HTMLElement
    // 焦点不在最上层 modal 内时先拉回 first，避免 Tab 把焦点带进背景。
    if (!modal.contains(document.activeElement)) {
      e.preventDefault()
      first.focus()
      return
    }
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus() }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus() }
  }
  if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'z' || e.key.toLowerCase() === 'y')) {
    const ae = document.activeElement as HTMLElement | null
    if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA' || ae.tagName === 'SELECT')) return
    // E3-005：contentEditable 但不在 .group-body 内（如组名行内编辑）交给浏览器原生撤销；
    // TipTap 组 notes 在 .group-body 内，继续走 performUndo 自定义栈。
    if (ae?.isContentEditable && !ae.closest?.('.group-body')) return
    let undoGid: string | undefined
    const gb = ae && ae.closest ? ae.closest('.group-body') : null
    if (gb) undoGid = gb.closest('.group-card')?.getAttribute('data-group-id') || undefined
    if (!undoGid && ui.focusedGroupId) undoGid = ui.focusedGroupId
    if (undoGid) {
      const handled = e.key.toLowerCase() === 'z' && !e.shiftKey ? performUndo(undoGid) : performRedo(undoGid)
      if (handled) { e.preventDefault(); return }
    }
  }
  if (e.key === 'Escape') {
    // 根因：confirm/choice 弹窗已在 capture 阶段用 stopImmediatePropagation 独占处理 Esc，
    // 全局兜底层必须直接 return 交还弹窗自处理，否则会连带关闭底层编辑弹窗丢失未保存内容。
    const toastStore = useToastStore()
    if (toastStore.confirmOpen || toastStore.choiceOpen) return
    // 优先层：命中即 return（独占关闭）。顺序即优先级。
    const priority: Array<() => boolean> = [
      () => {
        const ctx = useContextMenuStore()
        if (!ctx.open) return false
        ctx.hide(); return true
      },
      () => {
        if (!ui.modals.quickLook) return false
        closeQuickLook(); return true
      },
      () => { // A3-004
        const as = useActionSheetStore()
        if (!as.visible) return false
        as.hide(); return true
      },
      () => { // A2-006 Auth
        const auth = useAuthStore()
        if (!auth.authModalOpen) return false
        auth.authModalOpen = false; return true
      },
      () => { // A2-006 E2E unlock：与 App.onE2EClose 一致 drain pending
        if (!ui.modals.e2eUnlock) return false
        ui.modals.e2eUnlock = false
        try {
          const pending = useE2EStore().pendingUnlock.splice(0)
          for (const resolve of pending) { try { resolve(false) } catch { /* ignore */ } }
        } catch { /* store 未就绪 */ }
        return true
      },
      () => { if (!ui.modals.e2eSetup) return false; ui.modals.e2eSetup = false; return true },
      () => { if (!ui.modals.setPassword) return false; ui.modals.setPassword = false; return true },
      () => { if (!ui.modals.purchase) return false; ui.modals.purchase = false; return true },
      () => { if (!ui.modals.share) return false; ui.closeShareModal(); return true },
      () => { if (!ui.modals.aiEnrich) return false; ui.modals.aiEnrich = false; ui.aiEnrichTargetBmId = null; return true },
      () => { if (!ui.modals.vaultUnlock) return false; ui.modals.vaultUnlock = false; return true },
      () => { if (!ui.modals.vaultSetup) return false; ui.modals.vaultSetup = false; return true },
      () => { if (!ui.modals.e2eCanaryConflict) return false; ui.modals.e2eCanaryConflict = false; return true },
      () => { // A4-007
        if (!ui.overlays.feedback) return false
        ui.overlays.feedback = false; return true
      },
      () => { if (!ui.batchMode) return false; toggleBatchMode(); return true },
    ]
    for (const tryClose of priority) {
      if (tryClose()) return
    }
    // 兜底层：一次 Esc 清扫其余 modal / menu / panel（无 return，全部尝试）
    closeQuickLook(); closeBmModal(); closeCatModal(); closeAttrModal(); closeGroupEdit()
    if (ui.modals.purchase) ui.modals.purchase = false
    if (ui.modals.share) ui.closeShareModal()
    if (ui.modals.aiEnrich) { ui.modals.aiEnrich = false; ui.aiEnrichTargetBmId = null }
    if (ui.modals.vaultUnlock) ui.modals.vaultUnlock = false
    if (ui.modals.vaultSetup) ui.modals.vaultSetup = false
    if (ui.modals.e2eCanaryConflict) ui.modals.e2eCanaryConflict = false
    useContextMenuStore().hide(); hideSettingsMenu(); closeAddBmPopover()
    if (ui.panels.trash) ui.panels.trash = false
    if (ui.overlays.deadLinks) ui.overlays.deadLinks = false
    if (ui.panels.history) ui.panels.history = false
    if (ui.panels.rail) ui.panels.rail = false
    // detail 面板（AI 窗口/暂存卡）：OR 语义两态同清，防 detailCards 残留把面板留在半开态
    if (ui.panels.detail || (ui.detailCards?.length ?? 0) > 0) {
      ui.panels.detail = false
      ui.detailCards?.splice(0)
    }
    if (useAttrDropdownStore().open) useAttrDropdownStore().close()
    if (useBatchMoveStore().open) useBatchMoveStore().hide()
    if (useMfbStore().open) useMfbStore().hide()
    useToastStore().resolveConfirm(false)
  }
  if (ui.batchMode) {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      if (isInEditableField(document.activeElement, false)) return
      e.preventDefault(); selectAllBatch(); return
    }
    if ((e.key === 'Delete' || e.key === 'Backspace') && ui.batchSelected.length) {
      // 输入控件聚焦时让浏览器原生删字符，不劫持为批量删除（否则搜索框/内联编辑按 Backspace
      // 误删选中项并弹确认框打断编辑）。batchDelete 内有 showConfirm 二次确认，故仅体验问题。）
      if (isInEditableField(document.activeElement)) return
      e.preventDefault(); batchDelete(); return
    }
  }
}

/** 分享只读态写操作拦截提示（2s 节流，避免连按刷屏） */
let _shareDeniedAt = 0
function _toastShareDenied() {
  const now = Date.now()
  if (now - _shareDeniedAt < 2000) return
  _shareDeniedAt = now
  toast(t('share.denied'), false)
}
