import { onMounted, onUnmounted } from 'vue'
import { useUIStore } from '../stores/ui.js'
import { useE2EStore } from '../stores/e2e.js'
import { useVaultStore } from '../stores/vault.js'
import { isMobile, isTouchInteraction } from '../utils.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../config/constants.js'
import { useAttrDropdownStore } from '../stores/attrDropdown.js'
import { useMentionStore } from '../stores/overlay.js'

interface GlobalEventsOptions {
  onOpenDetail?: (id: string) => void
  onToggleGroupFocus?: (id: string) => void
  onRemoveGroupRef?: (gid: string, refGid: string) => void
  onRemoveBmFromGroup?: (bmId: string, gid: string) => void
  onVisit?: (e: Event | null, id?: string) => void
  onShowCtxMenu?: (e: MouseEvent, type: string, id: string) => void
}

/**
 * Global click/contextmenu event delegation.
 * Extracted from App.vue's inline handlers.
 */
const NON_TEXT_INPUT_TYPES = new Set([
  'checkbox', 'radio', 'range', 'file', 'button', 'submit', 'reset', 'image', 'hidden', 'color',
])

function resolveTargetElement(target: EventTarget | null): HTMLElement | null {
  if (target instanceof HTMLElement) return target
  if (target instanceof Element) return target as HTMLElement
  return (target as Node | null)?.parentElement ?? null
}

/**
 * 判定右键落点是否处于文本输入框或可编辑区域：
 * - 文本类 input（含 readonly，支持右键复制）/ textarea / select
 * - 可编辑的 contenteditable 区域，但排除显式 contenteditable="false" 的内嵌书签卡片（.group-inline-card）
 */
export function isEditableContextTarget(target: EventTarget | null): boolean {
  const el = resolveTargetElement(target)
  if (!el) return false

  const input = el.closest('input') as HTMLInputElement | null
  if (input) {
    return !NON_TEXT_INPUT_TYPES.has((input.type || 'text').toLowerCase())
  }
  if (el.closest('textarea, select')) return true

  const ce = el.closest('[contenteditable]')
  if (ce) {
    const val = (ce.getAttribute('contenteditable') ?? '').toLowerCase()
    return val !== 'false'
  }
  return Boolean(el.isContentEditable)
}

export function useGlobalEvents(options: GlobalEventsOptions = {}) {
  const ui = useUIStore()
  const {
    onOpenDetail,
    onToggleGroupFocus,
    onRemoveGroupRef, onRemoveBmFromGroup,
    onVisit, onShowCtxMenu,
  } = options

  let _lastActive = 0
  function onUserActive() {
    const now = Date.now()
    if (now - _lastActive < 3000) return
    _lastActive = now
    const e2e = useE2EStore()
    if (e2e.isUnlocked) e2e.resetLockTimer()
    const vault = useVaultStore()
    if (vault.isVaultUnlocked) vault.resetLockTimer()
  }

  function onResize() {
    // 直接读 matchMedia 而非 isMobile()，避免 resize 与 matchMedia change 事件
    // 触发顺序不确定时读到过时的 _isMobile 缓存值，导致切回桌面端后 isMobile 仍为 true、
    // 布局不恢复宫格、设置面板按钮禁用。
    const mobile = window.matchMedia('(max-width: 768px)').matches
    ui.setMobile(mobile)
  }

  function onGlobalClick(e: MouseEvent) {
    // Suppress click after long-press：长按抬起后的系统 click 与长按手势同点触发，
    // 不抑制会误触发卡片内 click 委派（如误展开/误访问）。原实现传一次性快照对象
    // { value: longPress.fired } 进来——快照创建瞬间取值 false，之后 longPress.fired
    // 翻 true 也反映不到快照，抑制分支永不生效。改读 store.lpFired（useApp 的 watch
    // 已把 longPress.fired 同步过去），读完清零，单次抑制语义保持。
    if (ui.lpFired) {
      ui.lpFired = false
      e.preventDefault()
      e.stopPropagation()
      return
    }

    // Close dropdowns when clicking outside
    if (!(e.target as HTMLElement).closest('.attr-filter-wrap')) useAttrDropdownStore().close()
    if (!(e.target as HTMLElement).closest('#mentionDrop, .group-body')) useMentionStore().hide()

    // Inline card interactions
    const gic = (e.target as HTMLElement).closest('.gic-btn')
    const gicRm = (e.target as HTMLElement).closest('.gic-remove')
    const gicName = (e.target as HTMLElement).closest('.gic-name')
    if (gic || gicRm || gicName) {
      const card = (e.target as HTMLElement).closest('.group-inline-card')
      if (card) {
        const gb = card.closest('.group-body')
        if (gb) {
          const gid = gb.closest('.group-card')?.getAttribute('data-group-id')
          const bmId = card.getAttribute('data-bm-id')
          const isRef = bmId && bmId.startsWith('ref:')
          const refGid = isRef ? bmId.slice(4) : null
          if (gic) {
            e.stopPropagation()
            if (isRef) onOpenDetail?.('group:' + refGid)
            else if (bmId) onOpenDetail?.(bmId)
          } else if (gicRm) {
            e.stopPropagation()
            if (isRef && gid) onRemoveGroupRef?.(gid, refGid!)
            else if (bmId && gid) onRemoveBmFromGroup?.(bmId, gid)
          } else if (gicName) {
            e.stopPropagation()
            if (isRef) onToggleGroupFocus?.(refGid!)
            else if (bmId) onVisit?.(null, bmId)
          }
          return
        }
      }
    }
  }

  function onContextMenu(e: MouseEvent) {
    // 任何文本输入框 / 文本域 / 下拉框 / 可编辑区域（含窄屏、移动端、扩展侧边栏、分享态弹窗、
    // 书签卡片行内编辑）：一律放行浏览器原生右键菜单，确保粘贴/复制/剪切/全选随时可用
    if (isEditableContextTarget(e.target)) return
    // 分享只读态：一律不弹右键菜单（菜单项全是写操作），并阻止浏览器默认菜单
    if (ui.shareMode) { e.preventDefault(); return }
    // 触屏交互（窄屏且无鼠标）走长按菜单；窄屏 + 鼠标（扩展侧边栏、拉窄的电脑窗口）照常弹右键菜单
    if (isTouchInteraction()) { e.preventDefault(); return }
    // AI 工作台与聊天面板区域：显示浏览器原生右键菜单（复制/粘贴/划词检索等），不触发书签自定义菜单
    if (ui.activeView === 'ai' && (e.target as HTMLElement).closest('#panelContent, .ai-workspace, #aiWorkspace')) return
    if ((e.target as HTMLElement).closest('.ai-workspace, #aiWorkspace, .chat-stream, .chat-panel-shell, .chat-dock-wrap, #detailPanel, .detail-panel, .chat-input-dock')) return
    if (ui.batchMode && (e.target as HTMLElement).closest('.card, .group-card, .group-body, .sub-sites')) return
    if (!onShowCtxMenu) return

    // 匹配到自定义菜单项时始终阻止浏览器默认菜单
    function showCtx(type: string, id: string) {
      e.preventDefault()
      onShowCtxMenu!(e, type, id)
    }

    const subSitesEl = (e.target as HTMLElement).closest('.sub-sites')
    if (subSitesEl) {
      const subItem = (e.target as HTMLElement).closest('.group-inline-card')
      if (!subItem) return  // 无 inline card 时不阻止原生菜单
      const subId = (subItem as HTMLElement).dataset.bmId || (subItem as HTMLElement).dataset.id
      if (subId) { ui.ctxCard = null; showCtx('sub', subId); return }
    }
    const inlineCard = (e.target as HTMLElement).closest('.group-inline-card')
    // 组编辑区域内（非 inline card）：显示浏览器原生右键菜单
    const groupBody = (e.target as HTMLElement).closest('.group-body')
    if (groupBody && !inlineCard) { return }
    if (inlineCard) {
      const gCard = inlineCard.closest('.group-card')
      if (gCard) { ui.ctxCard = inlineCard as HTMLElement; ui.ctxGid = (gCard as HTMLElement).dataset.groupId!; showCtx('group-card', inlineCard.getAttribute('data-bm-id')!); return }
    }
    const gCard = (e.target as HTMLElement).closest('.group-card')
    if (gCard) { ui.ctxCard = null; showCtx('group', (gCard as HTMLElement).dataset.groupId!); return }
    const bmCard = (e.target as HTMLElement).closest('.card')
    if (bmCard) { ui.ctxCard = null; showCtx('card', (bmCard as HTMLElement).dataset.id!); return }
    const railItem = (e.target as HTMLElement).closest('.rail-item')
    if (railItem) { const catId = (railItem as HTMLElement).dataset.catId; if (catId && catId !== CAT_ALL && catId !== CAT_UNCATEGORIZED) { showCtx('cat', catId); return } }
    if ((e.target as HTMLElement).closest('.icon-rail') && !(e.target as HTMLElement).closest('.rail-item') && !(e.target as HTMLElement).closest('.rail-logo') && !(e.target as HTMLElement).closest('.rail-bottom')) { showCtx('rail-empty', ''); return }
    if ((e.target as HTMLElement).closest('#panelContent') && !(e.target as HTMLElement).closest('.card') && !(e.target as HTMLElement).closest('.empty')) { showCtx('grid-empty', ''); return }
  }

  // 主要输入设备变化（插拔鼠标、平板切换触控笔 / 键盘）时同步交互方式
  const pointerMql = typeof window.matchMedia === 'function' ? window.matchMedia('(hover: hover) and (pointer: fine)') : null
  function onPointerChange(e: MediaQueryListEvent) { ui.setFinePointer(e.matches) }

  onMounted(() => {
    ui.setMobile(isMobile())
    if (pointerMql) {
      ui.setFinePointer(pointerMql.matches)
      pointerMql.addEventListener('change', onPointerChange)
    }
    window.addEventListener('resize', onResize)
    document.addEventListener('click', onGlobalClick)
    document.addEventListener('contextmenu', onContextMenu)
    document.addEventListener('pointerdown', onUserActive, { passive: true })
    document.addEventListener('keydown', onUserActive, { passive: true })
  })
  onUnmounted(() => {
    pointerMql?.removeEventListener('change', onPointerChange)
    window.removeEventListener('resize', onResize)
    document.removeEventListener('click', onGlobalClick)
    document.removeEventListener('contextmenu', onContextMenu)
    document.removeEventListener('pointerdown', onUserActive)
    document.removeEventListener('keydown', onUserActive)
  })
}
