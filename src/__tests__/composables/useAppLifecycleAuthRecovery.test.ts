import { afterEach, describe, expect, it, vi } from 'vitest'
import { registerAuthRecoverListeners } from '../../composables/useAppLifecycle.js'

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('useAppLifecycle registerAuthRecoverListeners', () => {
  const originalOnLine = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine')
  const originalVisibility = Object.getOwnPropertyDescriptor(Document.prototype, 'visibilityState')

  afterEach(() => {
    if (originalOnLine) Object.defineProperty(Navigator.prototype, 'onLine', originalOnLine)
    if (originalVisibility) Object.defineProperty(Document.prototype, 'visibilityState', originalVisibility)
  })

  function setOnline(val: boolean) {
    Object.defineProperty(Navigator.prototype, 'onLine', { configurable: true, get: () => val })
  }

  function setVisibility(state: 'visible' | 'hidden') {
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => state })
  }

  it.each(['logout', 'switch', 'dispose'])('恢复期间合并重复事件并丢弃过期订阅 %s', async mode => {
    setOnline(true)
    setVisibility('visible')
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const auth = {
      isLoggedIn: false, authModalOpen: false, user: { id: 'A' },
      ensureFreshSession: vi.fn(async () => { auth.isLoggedIn = true; return true }),
    }
    const subscribeRealtime = vi.fn()
    const cleanup = registerAuthRecoverListeners({
      auth, ui: { shareMode: false }, subscribeRealtime, bootstrapSignedInSession: () => gate,
    })
    window.dispatchEvent(new Event('online'))
    document.dispatchEvent(new Event('visibilitychange'))
    await flushMicrotasks()
    expect(auth.ensureFreshSession).toHaveBeenCalledOnce()
    if (mode === 'dispose') cleanup()
    else if (mode === 'logout') auth.isLoggedIn = false
    else auth.user = { id: 'B' }
    release()
    await flushMicrotasks()
    expect(subscribeRealtime).not.toHaveBeenCalled()
    cleanup()
  })

  it('切回窗口（focus）与切回前台时核对昵称 / 头像，卸载后不再核对', async () => {
    setOnline(true)
    setVisibility('visible')
    const refreshProfile = vi.fn(async () => {})
    const cleanup = registerAuthRecoverListeners({
      auth: { isLoggedIn: true, authModalOpen: false, user: { id: 'A' }, ensureFreshSession: vi.fn(async () => false), refreshProfile },
      ui: { shareMode: false }, subscribeRealtime: vi.fn(), bootstrapSignedInSession: vi.fn(),
    })
    vi.useFakeTimers()
    try {
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      await vi.advanceTimersByTimeAsync(50)
      expect(refreshProfile).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(50)
      expect(refreshProfile).toHaveBeenCalledTimes(1)
      window.dispatchEvent(new Event('focus'))
      setVisibility('hidden')
      await vi.advanceTimersByTimeAsync(120)
      expect(refreshProfile).toHaveBeenCalledTimes(1)
      setVisibility('visible')
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(120)
      expect(refreshProfile).toHaveBeenCalledTimes(2)
      window.dispatchEvent(new Event('focus'))
      cleanup()
      window.dispatchEvent(new Event('focus'))
      await vi.advanceTimersByTimeAsync(120)
      expect(refreshProfile).toHaveBeenCalledTimes(2)
    } finally {
      cleanup()
      vi.useRealTimers()
    }
  })

  it('联网恢复（online）从启动断网状态接回登录后，触发 bootstrap 与 subscribeRealtime', async () => {
    setOnline(true)
    setVisibility('visible')

    const auth = {
      isLoggedIn: false,
      authModalOpen: false,
      ensureFreshSession: vi.fn(async () => {
        auth.isLoggedIn = true
        return true
      }),
    }
    const ui = { shareMode: false }
    const bootstrapSignedInSession = vi.fn(async () => {})
    const subscribeRealtime = vi.fn()

    const cleanup = registerAuthRecoverListeners({
      auth,
      ui,
      bootstrapSignedInSession,
      subscribeRealtime,
    })

    window.dispatchEvent(new Event('online'))
    await flushMicrotasks()

    expect(auth.ensureFreshSession).toHaveBeenCalledTimes(1)
    expect(bootstrapSignedInSession).toHaveBeenCalledTimes(1)
    expect(subscribeRealtime).toHaveBeenCalledTimes(1)

    // 之后再次切回前台且原本已登录：只续期检查，不重复跑 bootstrap
    document.dispatchEvent(new Event('visibilitychange'))
    await flushMicrotasks()
    expect(auth.ensureFreshSession).toHaveBeenCalledTimes(2)
    expect(bootstrapSignedInSession).toHaveBeenCalledTimes(1)

    cleanup()
  })

  it('切到后台（hidden）或仍离线时忽略触发；分享态与登录弹窗打开时不补跑 bootstrap', async () => {
    setOnline(true)
    setVisibility('hidden')

    const auth = {
      isLoggedIn: false,
      authModalOpen: true,
      ensureFreshSession: vi.fn(async () => {
        auth.isLoggedIn = true
        return true
      }),
    }
    const ui = { shareMode: false }
    const bootstrapSignedInSession = vi.fn(async () => {})
    const subscribeRealtime = vi.fn()

    const cleanup = registerAuthRecoverListeners({
      auth,
      ui,
      bootstrapSignedInSession,
      subscribeRealtime,
    })

    // hidden 时忽略 visibilitychange
    document.dispatchEvent(new Event('visibilitychange'))
    await flushMicrotasks()
    expect(auth.ensureFreshSession).not.toHaveBeenCalled()

    // offline 时忽略 visibilitychange
    setVisibility('visible')
    setOnline(false)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushMicrotasks()
    expect(auth.ensureFreshSession).not.toHaveBeenCalled()

    // 切回联网后 authModalOpen 为 true：续期返回 true 但不跳过引导抢跑 bootstrap
    setOnline(true)
    document.dispatchEvent(new Event('visibilitychange'))
    await flushMicrotasks()
    expect(auth.ensureFreshSession).toHaveBeenCalledTimes(1)
    expect(bootstrapSignedInSession).not.toHaveBeenCalled()
    expect(subscribeRealtime).not.toHaveBeenCalled()

    // 卸载清理后不再监听事件
    cleanup()
    window.dispatchEvent(new Event('online'))
    await flushMicrotasks()
    expect(auth.ensureFreshSession).toHaveBeenCalledTimes(1)
  })
})
