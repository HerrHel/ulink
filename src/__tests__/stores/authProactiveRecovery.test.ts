import { createPinia, setActivePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { __setAuthDriverForTest, type AuthDriver, type AuthSession } from '../../lib/authDriver.js'
import { useAuthStore } from '../../stores/auth.js'

function makeSession(accessToken: string, expiresInSec: number): AuthSession {
  return {
    user: { id: 'u1', email: 'u1@example.com', user_metadata: {}, created_at: '2026-01-01T00:00:00Z' },
    accessToken,
    expires_at: Date.now() + expiresInSec * 1000,
  }
}

function createDriver(overrides: Partial<AuthDriver> = {}): AuthDriver & {
  emitAuthChange: (s: AuthSession | null) => void
} {
  let listener: ((s: AuthSession | null) => void) | null = null
  return {
    getSession: vi.fn(async () => ({ session: null, error: null })),
    refreshSession: vi.fn(async () => ({ session: null, error: null })),
    onAuthStateChange: (cb) => { listener = cb },
    emitAuthChange: (s) => { listener?.(s) },
    sendOtp: vi.fn(async () => ({ error: null })),
    verifyOtp: vi.fn(async () => ({ error: null })),
    signOut: vi.fn(async () => ({ error: null })),
    updateUserMeta: vi.fn(async () => ({ user: null, error: null })),
    signInWithPassword: vi.fn(async () => ({ error: null })),
    sendPasswordReset: vi.fn(async () => ({ error: null })),
    confirmPasswordReset: vi.fn(async () => ({ error: null })),
    signInWithOAuth: vi.fn(async () => ({ error: null })),
    claimLegacyIdentity: vi.fn(async () => ({ claimed: false, error: null })),
    ...overrides,
  }
}

describe('authStore proactive refresh & online/sleep recovery', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-15T10:00:00Z'))
    setActivePinia(createPinia())
  })

  afterEach(async () => {
    try {
      await useAuthStore().signOut()
    } catch { /* ignore */ }
    __setAuthDriverForTest(null)
    vi.clearAllTimers()
    vi.useRealTimers()
  })

  it('在 access_token 到期前 5 分钟自动静默续期，并在 signOut 后取消定时器', async () => {
    let current = makeSession('at-1', 3600) // 60 min 后过期 → 55 min 处触发
    const refreshMock = vi.fn(async () => {
      current = makeSession('at-2', 7200)
      return { session: current, error: null }
    })
    const driver = createDriver({
      getSession: vi.fn(async () => ({ session: current, error: null })),
      refreshSession: refreshMock,
    })
    __setAuthDriverForTest(driver)

    const auth = useAuthStore()
    await auth.init()
    expect(auth.isLoggedIn).toBe(true)
    expect(auth.session?.accessToken).toBe('at-1')
    expect(refreshMock).not.toHaveBeenCalled()

    // 推进 54 分钟：尚未到期前 5 分钟窗口
    await vi.advanceTimersByTimeAsync(54 * 60 * 1000)
    expect(refreshMock).not.toHaveBeenCalled()

    // 推进到 55 分钟后：主动续期触发并换取新凭证
    await vi.advanceTimersByTimeAsync(61 * 1000)
    expect(refreshMock).toHaveBeenCalledTimes(1)
    expect(auth.session?.accessToken).toBe('at-2')
    expect(auth.isLoggedIn).toBe(true)

    // 登出后不再有后台定时器触发刷新
    await auth.signOut()
    await vi.advanceTimersByTimeAsync(120 * 60 * 1000)
    expect(refreshMock).toHaveBeenCalledTimes(1)
  })

  it('recoverSession 命中 30s 节流时复查 driver.getSession，若他标签已写回会话则不登出', async () => {
    let storedSession: AuthSession | null = makeSession('at-init', 7200)
    const refreshMock = vi.fn(async () => {
      storedSession = makeSession('at-after-init-refresh', 7200)
      return { session: storedSession, error: null }
    })
    const getSessionMock = vi.fn<AuthDriver['getSession']>(async () => ({ session: storedSession, error: null }))
    // 第一次 init 时 getSession 报 error 触发一次 _recoverRefresh，记录 _lastRecoverAt
    getSessionMock.mockResolvedValueOnce({ session: null, error: { message: 'token expired' } })

    const driver = createDriver({
      getSession: getSessionMock,
      refreshSession: refreshMock,
    })
    __setAuthDriverForTest(driver)

    const auth = useAuthStore()
    await auth.init()
    expect(auth.isLoggedIn).toBe(true)
    expect(refreshMock).toHaveBeenCalledTimes(1)

    // 30s 内再次收到无会话事件（throttled），但本地已有其他标签刷新好的会话 → 保持登录
    driver.emitAuthChange(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(auth.isLoggedIn).toBe(true)
    expect(refreshMock).toHaveBeenCalledTimes(1)

    // 若复查本地也确实没有会话，才退回未登录
    storedSession = null
    driver.emitAuthChange(null)
    await vi.advanceTimersByTimeAsync(0)
    expect(auth.isLoggedIn).toBe(false)
  })

  it('ensureFreshSession：纯游客不发刷新请求，启动断网恢复或临近过期可无感接回（瞬断不清登录）', async () => {
    // 1) 纯游客：getSession 返回 { session: null, error: null }
    let mode: 'guest' | 'offline-recover' | 'logged' = 'guest'
    let current = makeSession('at-1', 120) // 2 分钟后过期（<5m 窗口）
    const refreshMock = vi.fn(async () => ({ session: makeSession('at-rehydrated', 7200), error: null }))
    const driver = createDriver({
      getSession: vi.fn(async () => {
        if (mode === 'guest') return { session: null, error: null }
        if (mode === 'offline-recover') return { session: null, error: { message: 'network offline' } }
        return { session: current, error: null }
      }),
      refreshSession: refreshMock,
    })
    __setAuthDriverForTest(driver)

    const auth = useAuthStore()
    await auth.init()
    expect(auth.isLoggedIn).toBe(false)
    expect(await auth.ensureFreshSession()).toBe(false)
    expect(refreshMock).not.toHaveBeenCalled()

    // 2) 启动时断网、联网后本地仍保留 refresh 凭证（getSession 返回 error）：ensureFreshSession 抢救回登录态
    mode = 'offline-recover'
    expect(await auth.ensureFreshSession()).toBe(true)
    expect(auth.isLoggedIn).toBe(true)
    expect(auth.session?.accessToken).toBe('at-rehydrated')
    expect(refreshMock).toHaveBeenCalledTimes(1)

    // 3) 已登录但距离下次续期不足 5 分钟、刷新遇到网络错误时，绝不清掉本地登录态
    mode = 'logged'
    await vi.advanceTimersByTimeAsync(35_000) // 跳过 30s recover 节流
    auth.session = current
    refreshMock.mockRejectedValueOnce(new Error('ETIMEDOUT'))
    const ok = await auth.ensureFreshSession()
    expect(ok).toBe(false)
    expect(auth.isLoggedIn).toBe(true)
  })
})
