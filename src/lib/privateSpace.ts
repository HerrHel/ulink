/**
 * privateSpace.ts — 当前是否在私密空间里（零依赖，供 lib/ 下的纯函数判断）
 *
 * 由 dataActionsIO.switchSpace 在切换空间时设置。在私密空间里：
 * - 会以明文写进本机的派生数据（版本历史、AI 会话、AI 学到的内容、死链记录）一律改为加密或不写；
 * - AI 请求默认不发，用户确认后才放行，离开（含锁定）即失效。
 */
let active = false
let aiAllowed = false
const leaveHandlers = new Set<() => void>()

export function inPrivateSpace(): boolean { return active }

export function setPrivateSpace(on: boolean): void {
  aiAllowed = false
  if (active === on) return
  active = on
  if (!on) for (const fn of leaveHandlers) fn()
}

/** 离开私密空间时清掉内存里的私密内容 */
export function onLeavePrivateSpace(fn: () => void): () => void {
  leaveHandlers.add(fn)
  return () => { leaveHandlers.delete(fn) }
}

export function isPrivateAiBlocked(): boolean { return active && !aiAllowed }
export function allowPrivateAi(): void { if (active) aiAllowed = true }
