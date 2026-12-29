/**
 * useSyncRealtime-subscribe.test.ts — CloudBase 20s 轮询的订阅 / 退订行为契约
 *
 * 锁住的真行为契约：
 * - 已登录 + 回调 → realtimeStatus=connected，每 20s 经 withLock 拉一次，退订后停表
 * - 未登录（无 userId）→ 早退：不置 connected、不建定时器
 * - 重复 subscribe → 不叠加定时器
 * - 未传回调时沿用上一次的回调（漏传不让轮询静默停掉）
 * - 页面切到后台停表；切回前台重新计时（立即同步由 useCloudSync 负责，这里不重复拉）
 *
 * 2026-11-29（Supabase 退役 P3-c，docs/SUPABASE_RETIREMENT.md）：源模块删除了 Supabase Realtime
 * channel / 代际守门 / 指数退避重连，本文件对应删除那些用例与 fake supabase channel 桩，
 * 只保留生产（CloudBase）轮询的契约，并补上前后台切换。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

// 与 useSyncRealtime.ts 的 POLL_INTERVAL_MS 对应；改源码常量时这里要同步
const POLL_MS = 20_000

async function withAuth(userId = 'user-cb') {
  const { useAuthStore } = await import('../../stores/auth.js')
  ;(useAuthStore() as any).user = { id: userId, email: 'a@b.com' }
}
async function withoutAuth() {
  const { useAuthStore } = await import('../../stores/auth.js')
  ;(useAuthStore() as any).user = null
}

/** jsdom 的 document.hidden 只读：用 defineProperty 覆盖后派发 visibilitychange */
function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
  document.dispatchEvent(new Event('visibilitychange'))
}

beforeEach(async () => {
  setActivePinia(createPinia())
  vi.clearAllMocks()
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => false })
  // 轮询句柄是模块级 let：每测先退订，复位到干净状态
  const { unsubscribeRealtime } = await import('../../composables/domain/useSyncRealtime.js')
  unsubscribeRealtime()
})
afterEach(async () => {
  const { unsubscribeRealtime } = await import('../../composables/domain/useSyncRealtime.js')
  unsubscribeRealtime()
  vi.useRealTimers()
})

describe('subscribeRealtime — CloudBase 20s 轮询', () => {
  it('已登录 + 回调 → status=connected，每 20s 拉一次，退订后停表', async () => {
    vi.useFakeTimers()
    await withAuth()
    const { subscribeRealtime, unsubscribeRealtime } = await import('../../composables/domain/useSyncRealtime.js')
    const { useSyncStore } = await import('../../stores/sync.js')
    const pull = vi.fn().mockResolvedValue(true)

    subscribeRealtime(pull)
    expect(useSyncStore().realtimeStatus).toBe('connected')
    expect(pull).not.toHaveBeenCalled() // 不立即拉，等第一个间隔

    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(pull).toHaveBeenCalledTimes(1)

    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(pull).toHaveBeenCalledTimes(2)

    unsubscribeRealtime()
    expect(useSyncStore().realtimeStatus).toBe('disconnected')
    await vi.advanceTimersByTimeAsync(POLL_MS * 2)
    expect(pull).toHaveBeenCalledTimes(2) // 停表后不再拉
  })

  it('未登录（无 userId）→ 早退：不置 connected、不建定时器', async () => {
    vi.useFakeTimers()
    await withoutAuth()
    const { subscribeRealtime } = await import('../../composables/domain/useSyncRealtime.js')
    const { useSyncStore } = await import('../../stores/sync.js')
    const pull = vi.fn().mockResolvedValue(true)

    subscribeRealtime(pull)
    expect(useSyncStore().realtimeStatus).toBe('disconnected')
    await vi.advanceTimersByTimeAsync(POLL_MS * 2)
    expect(pull).not.toHaveBeenCalled()
  })

  it('首轮按客户端错峰，后续保持每 20 秒一次', async () => {
    vi.useFakeTimers()
    await withAuth()
    const { subscribeRealtime } = await import('../../composables/domain/useSyncRealtime.js')
    const pull = vi.fn().mockResolvedValue(true)
    const random = vi.spyOn(Math, 'random').mockReturnValue(0.8)
    try { subscribeRealtime(pull) } finally { random.mockRestore() }
    await vi.advanceTimersByTimeAsync(15_999)
    expect(pull).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(pull).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(19_999)
    expect(pull).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(pull).toHaveBeenCalledTimes(2)
  })

  it('超限或失败后退回一分钟，成功后恢复', async () => {
    vi.useFakeTimers()
    await withAuth()
    const { subscribeRealtime } = await import('../../composables/domain/useSyncRealtime.js')
    const pull = vi.fn().mockResolvedValueOnce(false).mockResolvedValue(true)
    subscribeRealtime(pull)
    await vi.advanceTimersByTimeAsync(74000)
    expect(pull).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(26000)
    expect(pull).toHaveBeenCalledTimes(3)
  })

  it('慢请求跨过多轮时只保留一个轮询，完成后可再拉取', async () => {
    vi.useFakeTimers()
    await withAuth()
    const { subscribeRealtime } = await import('../../composables/domain/useSyncRealtime.js')
    let finish!: (ok: boolean) => void
    const pull = vi.fn().mockImplementationOnce(() => new Promise<boolean>(resolve => { finish = resolve }))
      .mockResolvedValue(true)
    subscribeRealtime(pull)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(pull).toHaveBeenCalledTimes(1)
    finish(true)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(pull).toHaveBeenCalledTimes(2)
  })

  it('重复 subscribe → 不重复建定时器（防轮询叠加）', async () => {
    vi.useFakeTimers()
    await withAuth()
    const { subscribeRealtime } = await import('../../composables/domain/useSyncRealtime.js')
    const pull = vi.fn().mockResolvedValue(true)

    subscribeRealtime(pull)
    subscribeRealtime(pull)
    subscribeRealtime(pull)

    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(pull).toHaveBeenCalledTimes(1) // 只有一个定时器在跑
  })

  it('未传回调时沿用上一次的回调继续轮询（漏传不该让轮询静默停掉）', async () => {
    vi.useFakeTimers()
    await withAuth()
    const { subscribeRealtime, unsubscribeRealtime } = await import('../../composables/domain/useSyncRealtime.js')
    const first = vi.fn().mockResolvedValue(true)

    subscribeRealtime(first)
    unsubscribeRealtime()
    subscribeRealtime() // 不传 onPullChanges

    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(first).toHaveBeenCalledTimes(1)
  })

  it('切到后台停表；切回前台只重新计时，不与 useCloudSync 重复拉取', async () => {
    vi.useFakeTimers()
    await withAuth()
    const { subscribeRealtime } = await import('../../composables/domain/useSyncRealtime.js')
    const pull = vi.fn().mockResolvedValue(true)

    subscribeRealtime(pull)
    setHidden(true)
    await vi.advanceTimersByTimeAsync(POLL_MS * 3)
    expect(pull).not.toHaveBeenCalled() // 后台不拉

    setHidden(false)
    await vi.advanceTimersByTimeAsync(0)
    expect(pull).not.toHaveBeenCalled()

    await vi.advanceTimersByTimeAsync(POLL_MS)
    expect(pull).toHaveBeenCalledTimes(1) // 重新计时后按间隔继续
  })
})
