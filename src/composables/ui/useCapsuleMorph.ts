/**
 * useCapsuleMorph.ts — 输入胶囊的形态迁移（FLIP），自 AiWorkspace.vue 拆出
 *
 * 首问提交 / 开新对话时，输入框在「居中大胶囊」与「底部 dock」之间是一段位移，而不是两个控件硬切。
 * 做法：拿到源胶囊的 rect → 等 DOM 换成目标胶囊 → 先把目标胶囊用 transform 摆回源位置，再放回原位。
 * 缩放只按宽度比（约 0.94），文字不会被拉变形。结构不同（例如带附件行导致高度差）或系统要求
 * 减少动效时直接跳过，不硬凑。
 */
import { nextTick, onUnmounted } from 'vue'

/** 胶囊容器（输入框所在的 .ai-capsule-input-container） */
export function findCapsule(el: HTMLElement | null | undefined): HTMLElement | null {
  return (el?.closest('.ai-capsule-input-container') as HTMLElement | null) ?? null
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function useCapsuleMorph() {
  /**
   * morph 的重入代次与收尾队列：
   * - 同一胶囊被连续 morph（提交后立刻开新对话）时，旧代次的 rAF 回调与收尾
   *   直接作废，避免两套 inline transform 互相覆盖（审计 #14）。
   * - 收尾任务登记进集合，卸载时统一执行，不留悬空 timer 监听。
   */
  const morphToken = new WeakMap<HTMLElement, number>()
  const morphCleanups = new Set<() => void>()

  async function morphCapsule(from: DOMRect | null, getTarget: () => HTMLElement | null) {
    if (!from || prefersReducedMotion()) return
    await nextTick()
    const to = getTarget()
    if (!to) return
    const rect = to.getBoundingClientRect()
    if (!rect.width || !rect.height) return
    // 高度差过大说明两边结构不一样（比如一侧多了附件行），位移会在结尾「跳」一下
    if (Math.abs(rect.height - from.height) > 10) return
    const dy = from.top - rect.top
    if (Math.abs(dy) < 40) return
    const dx = from.left - rect.left
    // 用真实宽度比做缩放，两端才能严丝合缝地接上；比例差太多说明不是同一个形态，直接跳过
    const scale = from.width / rect.width
    if (!Number.isFinite(scale) || scale < 0.75 || scale > 1.35) return
    const token = (morphToken.get(to) ?? 0) + 1
    morphToken.set(to, token)
    to.style.transformOrigin = 'top left'
    to.style.willChange = 'transform'
    to.style.transition = 'none'
    to.style.transform = `translate(${dx}px, ${dy}px) scale(${scale})`
    void to.offsetWidth // 提交起始帧，否则浏览器会把两次赋值合并成「没有动画」
    requestAnimationFrame(() => {
      if (morphToken.get(to) !== token) return
      to.style.transition = 'transform 0.34s cubic-bezier(0.4, 0, 0.2, 1)'
      to.style.transform = 'translate(0, 0) scale(1)'
    })
    // 收尾用 transitionend 而不是固定 timer（审计 #14/#15）：
    // 1) 动画被打断/页面切后台时 timer 与真实结束时刻脱节，inline
    //    transition/transform 会多覆盖一段 drag-over 与 focus 的 CSS 过渡；
    // 2) 600ms 只是兜底保险（transitionend 万一不触发），先到先清。
    const cleanup = () => {
      to.removeEventListener('transitionend', onEnd)
      window.clearTimeout(fallback)
      morphCleanups.delete(cleanup)
      if (morphToken.get(to) !== token) return
      morphToken.delete(to)
      to.style.transform = ''
      to.style.transition = ''
      to.style.willChange = ''
      to.style.transformOrigin = ''
    }
    const onEnd = (e: TransitionEvent) => {
      if (e.target !== to || e.propertyName !== 'transform') return
      cleanup()
    }
    to.addEventListener('transitionend', onEnd)
    const fallback = window.setTimeout(cleanup, 600)
    morphCleanups.add(cleanup)
  }

  onUnmounted(() => {
    // 在途 morph 的收尾统一执行：清掉 inline transform/transition 与兜底 timer（审计 #14）
    for (const cleanup of [...morphCleanups]) cleanup()
    morphCleanups.clear()
  })

  return { morphCapsule }
}
