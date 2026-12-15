import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const mockAuth: {
  getSession: ReturnType<typeof vi.fn>
  refreshSession: ReturnType<typeof vi.fn>
  onAuthStateChange: ReturnType<typeof vi.fn>
  getUser: ReturnType<typeof vi.fn>
} = {
  getSession: vi.fn(),
  refreshSession: vi.fn(),
  onAuthStateChange: vi.fn(),
  getUser: vi.fn(),
}

vi.mock('../../lib/cloudbase.js', () => ({
  getCbAuth: () => mockAuth,
  getCbDb: () => ({}),
}))

describe('authDriver guard & getApiToken expiry refresh', () => {
  beforeEach(() => {
    vi.resetModules()
    mockAuth.getSession.mockReset()
    mockAuth.refreshSession.mockReset()
    mockAuth.onAuthStateChange.mockReset()
    mockAuth.getUser.mockReset()
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  it('createCloudBaseAuthDriver.refreshSession 同标签并发调用单飞，仅发起一次后端刷新', async () => {
    let resolveRefresh!: (val: unknown) => void
    mockAuth.refreshSession.mockImplementation(
      () => new Promise((resolve) => { resolveRefresh = resolve }),
    )

    const { createCloudBaseAuthDriver } = await import('../../lib/authDriver.js')
    const driver = createCloudBaseAuthDriver()

    const p1 = driver.refreshSession!()
    const p2 = driver.refreshSession!()
    const p3 = driver.refreshSession!()

    expect(mockAuth.refreshSession).toHaveBeenCalledTimes(1)

    resolveRefresh({
      data: {
        session: {
          access_token: 'at-refreshed',
          refresh_token: 'rt-refreshed',
          expires_at: new Date(Date.now() + 7200_000).toISOString(),
          user: { id: 'u1', email: 'u1@example.com' },
        },
      },
      error: null,
    })

    const [r1, r2, r3] = await Promise.all([p1, p2, p3])
    expect((r1.session as unknown as Record<string, unknown>)?.access_token).toBe('at-refreshed')
    expect((r2.session as unknown as Record<string, unknown>)?.access_token).toBe('at-refreshed')
    expect((r3.session as unknown as Record<string, unknown>)?.access_token).toBe('at-refreshed')

    // 完成后后续新的 refreshSession 调用仍可正常触发
    mockAuth.refreshSession.mockResolvedValueOnce({
      data: {
        session: {
          access_token: 'at-refreshed-2',
          refresh_token: 'rt-refreshed-2',
          user: { id: 'u1', email: 'u1@example.com' },
        },
      },
      error: null,
    })
    const r4 = await driver.refreshSession!()
    expect(mockAuth.refreshSession).toHaveBeenCalledTimes(2)
    expect((r4.session as unknown as Record<string, unknown>)?.access_token).toBe('at-refreshed-2')
  })

  it('getApiToken 在既有会话 expires_at 临近过期（<=15s）时主动刷新并返回新 token', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-12-15T10:00:00Z'))

    const { getApiToken, __setAuthDriverForTest } = await import('../../lib/authDriver.js')
    const refreshSpy = vi.fn(async () => ({
      session: {
        user: { id: 'u1', email: 'u1@example.com', user_metadata: {}, created_at: '' },
        accessToken: 'at-fresh',
        expires_at: Date.now() + 7200_000,
      },
      error: null,
    }))

    __setAuthDriverForTest({
      async getSession() {
        return {
          session: {
            user: { id: 'u1', email: 'u1@example.com', user_metadata: {}, created_at: '' },
            accessToken: 'at-expiring-soon',
            expires_at: Date.now() + 5_000,
          },
          error: null,
        }
      },
      refreshSession: refreshSpy,
      onAuthStateChange: () => {},
      sendOtp: async () => ({ error: null }),
      verifyOtp: async () => ({ error: null }),
      signOut: async () => ({ error: null }),
      updateUserMeta: async () => ({ user: null, error: null }),
      signInWithPassword: async () => ({ error: null }),
      sendPasswordReset: async () => ({ error: null }),
      confirmPasswordReset: async () => ({ error: null }),
      signInWithOAuth: async () => ({ error: null }),
      claimLegacyIdentity: async () => ({ claimed: false, error: null }),
    })

    const tok = await getApiToken()
    expect(tok).toBe('at-fresh')
    expect(refreshSpy).toHaveBeenCalledTimes(1)

    __setAuthDriverForTest(null)
  })

  it('getApiToken 对未登录纯游客（session=null, error=null）不触发 refreshSession', async () => {
    const { getApiToken, __setAuthDriverForTest } = await import('../../lib/authDriver.js')
    const refreshSpy = vi.fn(async () => ({ session: null, error: null }))

    __setAuthDriverForTest({
      getSession: async () => ({ session: null, error: null }),
      refreshSession: refreshSpy,
      onAuthStateChange: () => {},
      sendOtp: async () => ({ error: null }),
      verifyOtp: async () => ({ error: null }),
      signOut: async () => ({ error: null }),
      updateUserMeta: async () => ({ user: null, error: null }),
      signInWithPassword: async () => ({ error: null }),
      sendPasswordReset: async () => ({ error: null }),
      confirmPasswordReset: async () => ({ error: null }),
      signInWithOAuth: async () => ({ error: null }),
      claimLegacyIdentity: async () => ({ claimed: false, error: null }),
    })

    const tok = await getApiToken()
    expect(tok).toBe('')
    expect(refreshSpy).not.toHaveBeenCalled()

    __setAuthDriverForTest(null)
  })
})
