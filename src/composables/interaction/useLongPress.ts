/**
 * useLongPress — 移动端长按触发操作菜单
 * 从 event-delegation.js 提取的 pointer event 长按逻辑。
 * 检测 touch 设备上的长按手势，触发 showActionSheet 回调。
 */
import { ref, onMounted, onUnmounted, type Ref } from 'vue'
import { isTouchInteraction } from '../../utils.js'
import { showActionSheet } from '../ui/useUI.js'
import { useUIStore } from '../../stores/ui.js'

const LP_DELAY = 500
const LP_SLOP = 10

interface ActionItem {
  label: string
  action: () => void
  danger?: boolean
}

export function useLongPress(getActions: (card: HTMLElement) => ActionItem[] | null): { fired: Ref<boolean> } {
  let _target: HTMLElement | null = null
  let _timer: ReturnType<typeof setTimeout> | null = null
  // H17：旧实现用普通 let + getter，useApp 的 watch(() => longPress.fired) 只在初始化触发一次，
  // 长按后 _fired=true 永不驱动 lpFired，合成 click 抑制失效。改为 ref 后 watch 能正确响应。
  const fired = ref(false)
  let _startX = 0
  let _startY = 0
  let _resetTimer: ReturnType<typeof setTimeout> | null = null

  function cancel() {
    if (_timer) { clearTimeout(_timer); _timer = null }
    _target = null
  }

  function onPtrDown(e: PointerEvent) {
    // 只在触屏交互下生效；有鼠标时用右键菜单
    if (!isTouchInteraction()) return
    // 防上一个 pointerdown 的 pointerup 丢失（系统手势抢占/拖出窗口）时旧定时器残留，
    // 500ms 后突然弹出上一张卡片的操作菜单。
    cancel()
    if ((e.pointerType === 'touch' && !e.isPrimary) || useUIStore().batchMode) return
    if ((e.target as HTMLElement).closest('input, textarea, select, [contenteditable="true"]')) return
    // 分类（rail-item）长按优先：rail-item 自身是 <button>，须在 button 排除前命中。
    // 仅带 data-cat-id 的真实分类（全部/未分类虚拟项由调用方 getActions 过滤）。
    const rail = (e.target as HTMLElement).closest('.rail-item') as HTMLElement | null
    if (rail) {
      if (rail.dataset.catId && !rail.closest('.rail-bottom')) {
        _target = rail
        _startX = e.clientX
        _startY = e.clientY
        _timer = setTimeout(() => {
          _timer = null
          if (!rail.isConnected || useUIStore().batchMode) return
          fired.value = true
          const actions = getActions(rail)
          if (actions) showActionSheet(actions)
        }, LP_DELAY)
        return
      }
      return
    }
    if ((e.target as HTMLElement).closest('button')) return
    const card = (e.target as HTMLElement).closest('.card,.group-card') as HTMLElement
    if (!card || card.classList.contains('group-card-focus')) return
    _target = card
    _startX = e.clientX
    _startY = e.clientY
    _timer = setTimeout(() => {
      _timer = null
      if (!card.isConnected || useUIStore().batchMode) return
      fired.value = true
      const actions = getActions(card)
      if (actions) {
        showActionSheet(actions)
      }
    }, LP_DELAY)
  }

  function onPtrMove(e: PointerEvent) {
    if (!_target) return
    if (Math.abs(e.clientX - _startX) > LP_SLOP || Math.abs(e.clientY - _startY) > LP_SLOP) cancel()
  }

  /** E3-004：pointerup/pointercancel 共用 fired 复位，避免 cancel 后 fired 长期 true */
  function scheduleFiredReset() {
    if (!fired.value) return
    if (_resetTimer) clearTimeout(_resetTimer)
    _resetTimer = setTimeout(() => { fired.value = false; _resetTimer = null }, 200)
  }

  function onPtrUp() {
    scheduleFiredReset()
    cancel()
  }

  function onPtrCancel() {
    scheduleFiredReset()
    cancel()
  }

  onMounted(() => {
    window.addEventListener('blur', onPtrCancel)
    document.addEventListener('visibilitychange', onPtrCancel)
    document.addEventListener('pointerdown', onPtrDown, { passive: true })
    document.addEventListener('pointermove', onPtrMove, { passive: true })
    document.addEventListener('pointerup', onPtrUp, { passive: true })
    document.addEventListener('pointercancel', onPtrCancel, { passive: true })
  })

  onUnmounted(() => {
    cancel()
    if (_resetTimer) { clearTimeout(_resetTimer); _resetTimer = null }
    window.removeEventListener('blur', onPtrCancel)
    document.removeEventListener('visibilitychange', onPtrCancel)
    document.removeEventListener('pointerdown', onPtrDown)
    document.removeEventListener('pointermove', onPtrMove)
    document.removeEventListener('pointerup', onPtrUp)
    document.removeEventListener('pointercancel', onPtrCancel)
  })

  return { fired }
}
