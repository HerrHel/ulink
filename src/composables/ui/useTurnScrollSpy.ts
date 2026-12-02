/**
 * useTurnScrollSpy.ts — 左侧消息锚点（ChatTurnRail）的滚动高亮 + 点击跳转，自 AiWorkspace.vue 拆出
 *
 * 以 [data-turn-id] 为锚点（ChatStream 每条用户消息都带），滚过「顶栏让位线」的最后一条即当前轮。
 */
import { nextTick, onMounted, onUnmounted, ref, watch, type Ref } from 'vue'
import type { ChatTurn } from '../../lib/ai/chatSessions.js'
import { buildTurnAnchors } from '../../lib/ai/turnAnchors.js'

export interface TurnScrollSpyOptions {
  scrollRef: Ref<HTMLElement | null>
  chatTurns: Ref<ChatTurn[]>
  isEmpty: Ref<boolean>
  /** 跳转前告知自动吸底逻辑「这是一次主动滚动」 */
  notifyManualScroll: (target: number) => void
}

export function useTurnScrollSpy(opts: TurnScrollSpyOptions) {
  const activeTurnId = ref<string | null>(null)
  let spyRafId = 0

  function updateActiveTurnId() {
    spyRafId = 0
    const container = opts.scrollRef.value
    if (!container) return
    if (opts.isEmpty.value) return
    const els = Array.from(container.querySelectorAll<HTMLElement>('[data-turn-id]'))
    if (els.length === 0) {
      activeTurnId.value = null
      return
    }
    // 让出常驻会话顶栏：只有滚过这条线的提问才算「当前轮」
    const threshold = container.getBoundingClientRect().top + 88
    let current: string | null = null
    for (const el of els) {
      if (el.getBoundingClientRect().top > threshold) break
      current = el.dataset.turnId || null
    }
    activeTurnId.value = current || els[0].dataset.turnId || null
  }

  function onScrollSpy() {
    if (spyRafId || typeof requestAnimationFrame !== 'function') return
    spyRafId = requestAnimationFrame(updateActiveTurnId)
  }

  function jumpToTurn(id: string) {
    const container = opts.scrollRef.value
    if (!container) return
    // 用 dataset 比对而不是拼 CSS 选择器，避免 turn.id 里出现特殊字符导致选择器异常
    const el = Array.from(container.querySelectorAll<HTMLElement>('[data-turn-id]'))
      .find(node => node.dataset.turnId === id)
    if (!el) return
    activeTurnId.value = id
    // 只滚内层 .ai-scroll-view：scrollIntoView 会连带滚动外层 .panel-content / 页面，
    // 用户实测「定位一条消息却把整个页面上移」（左侧导航与标题一起跑掉）。
    const delta = el.getBoundingClientRect().top - container.getBoundingClientRect().top
    const target = Math.max(0, container.scrollTop + delta - 56) // 让出常驻会话顶栏（46px）
    opts.notifyManualScroll(target)
    if (typeof container.scrollTo === 'function') {
      container.scrollTo({ top: target, behavior: 'smooth' })
    } else {
      container.scrollTop = target
    }
  }

  // 会话切换 / 新消息后重算高亮；首次渲染给一个默认值，避免所有点都不亮
  watch(opts.chatTurns, () => {
    nextTick(() => {
      updateActiveTurnId()
      if (!activeTurnId.value) {
        const anchors = buildTurnAnchors(opts.chatTurns.value)
        activeTurnId.value = anchors.length ? anchors[anchors.length - 1].id : null
      }
    })
  })

  onMounted(() => {
    opts.scrollRef.value?.addEventListener('scroll', onScrollSpy, { passive: true })
    updateActiveTurnId()
  })

  onUnmounted(() => {
    opts.scrollRef.value?.removeEventListener('scroll', onScrollSpy)
    if (spyRafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(spyRafId)
  })

  return { activeTurnId, jumpToTurn }
}
