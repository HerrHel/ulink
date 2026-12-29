/**
 * 登录态「自己掉了」的修复回归（2026-11-13）
 *
 * 背景：CloudBase 的 `getSession()` 只读本地凭证、不比较 `expires_at`，
 * 内部调的是 `getUser(false)`（不 refresh）。于是 access token（约 2h）过期后，
 * 一次页面刷新就会拿到 401 → 前端判定未登录，而 refresh_token 其实还活着。
 *
 * 修复要点（本文件锁住）：
 *   1) `init()`：getSession 报错时先 refreshSession 抢救，成功即保持登录；
 *   2) 运行中收到「无会话」事件时同样先抢救，成功则完全不改变登录态；
 *   3) 抢救失败才落回登出（并照旧锁定 E2E / Vault）；
 *   4) 用户主动退出时不抢救（否则会用未清干净的 refresh_token 登回来）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { __setAuthDriverForTest, type AuthDriver, type AuthErrorLike, type AuthSession } from '../../lib/authDriver.js'
import { K_SESSION_HINT, useAuthStore } from '../../stores/auth.js'
import { useE2EStore } from '../../stores/e2e.js'
import { CB_SDK_LOAD_FAILED } from '../../lib/cbCredentials.js'

function fakeSession(id = 'u1'): AuthSession {
  return { accessToken: 'tok-new', user: { id, email: 'u@example.com' } } as unknown as AuthSession
}

type SessionResult = { session: AuthSession | null; error: AuthErrorLike | null }

/** 假驱动：记录调用序列，可保存 onAuthStateChange 回调供测试触发 */
function makeDriver(opts: {
  onGetSession?: () => Promise<SessionResult>
  onRefresh?: () => Promise<SessionResult>
} = {}) {
  const calls: string[] = []
  let emit: ((s: AuthSession | null) => void) | null = null
  const driver: AuthDriver = {
    async getSession() {
      calls.push('getSession')
      return opts.onGetSession ? opts.onGetSession() : { session: null, error: null }
    },
    async refreshSession() {
      calls.push('refreshSession')
      return opts.onRefresh ? opts.onRefresh() : { session: null, error: { message: 'no refresh token' } }
    },
    onAuthStateChange(cb) {
      emit = cb
    },
    async updateUserMeta() {
      return { user: null, error: null }
    },
    async sendOtp() {
      return { error: null }
    },
    async verifyOtp() {
      return { error: null }
    },
    async signInWithPassword() {
      return { error: null }
    },
    async sendPasswordReset() {
      return { error: null }
    },
    async confirmPasswordReset() {
      return { error: null }
    },
    async signOut() {
      calls.push('signOut')
      return { error: null }
    },
    async signInWithOAuth() {
      return { error: null }
    },
    async claimLegacyIdentity() {
      return { claimed: false, error: null }
    },
  }
  return { driver, calls, emit: (s: AuthSession | null) => emit?.(s) }
}

beforeEach(() => {
  setActivePinia(createPinia())
  __setAuthDriverForTest(null)
})

describe('init 时的令牌过期抢救', () => {
  it('getSession 报错（401）但 refresh 成功 → 保持登录', async () => {
    const { driver, calls } = makeDriver({
      onGetSession: async () => ({ session: null, error: { message: 'invalid jwt' } }),
      onRefresh: async () => ({ session: fakeSession(), error: null }),
    })
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    await store.init()
    expect(store.isLoggedIn).toBe(true)
    expect(store.userEmail).toBe('u@example.com')
    expect(calls).toContain('refreshSession')
  })

  it('getSession 报错且 refresh 也失败 → 按未登录处理（refresh_token 真过期）', async () => {
    const { driver } = makeDriver({
      onGetSession: async () => ({ session: null, error: { message: 'invalid jwt' } }),
      onRefresh: async () => ({ session: null, error: { message: 'invalid_grant' } }),
    })
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    await store.init()
    expect(store.isLoggedIn).toBe(false)
  })

  it('getSession 正常时不做多余刷新', async () => {
    const { driver, calls } = makeDriver({ onGetSession: async () => ({ session: fakeSession(), error: null }) })
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    await store.init()
    expect(store.isLoggedIn).toBe(true)
    expect(calls).not.toContain('refreshSession')
  })
})

describe('「正在恢复登录」提示（isRestoring）', () => {
  beforeEach(() => localStorage.removeItem(K_SESSION_HINT))

  it('从未登录过的访客：加载中也不显示恢复中', () => {
    expect(useAuthStore().loading).toBe(true)
    expect(useAuthStore().isRestoring).toBe(false)
  })

  it('登录过：查清前显示恢复中，恢复后消失', async () => {
    localStorage.setItem(K_SESSION_HINT, '1')
    const { driver } = makeDriver({ onGetSession: async () => ({ session: fakeSession(), error: null }) })
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    expect(store.isRestoring).toBe(true)
    await store.init()
    expect(store.isLoggedIn).toBe(true)
    expect(store.isRestoring).toBe(false)
  })

  it('登录组件下载失败：持续显示恢复中，标记保留', async () => {
    localStorage.setItem(K_SESSION_HINT, '1')
    const { driver } = makeDriver({
      onGetSession: async () => ({ session: null, error: { message: 'x', code: CB_SDK_LOAD_FAILED } }),
    })
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    await store.init()
    expect(store.isRestoring).toBe(true)
    expect(localStorage.getItem(K_SESSION_HINT)).toBe('1')
  })

  it('明确没有会话：清掉标记，下次打开直接显示登录入口', async () => {
    localStorage.setItem(K_SESSION_HINT, '1')
    __setAuthDriverForTest(makeDriver().driver)
    const store = useAuthStore()
    await store.init()
    expect(store.isRestoring).toBe(false)
    expect(localStorage.getItem(K_SESSION_HINT)).toBeNull()
  })

  it('登录写入标记，主动退出清除', async () => {
    const { driver, emit } = makeDriver()
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    await store.init()
    emit(fakeSession())
    expect(localStorage.getItem(K_SESSION_HINT)).toBe('1')
    await store.signOut()
    expect(localStorage.getItem(K_SESSION_HINT)).toBeNull()
    expect(store.isRestoring).toBe(false)
  })
})

describe('运行中「会话消失」事件的抢救', () => {
  it('抢救成功 → 保持登录，不触发敏感密钥上锁', async () => {
    const { driver, emit } = makeDriver({
      onGetSession: async () => ({ session: fakeSession(), error: null }),
      onRefresh: async () => ({ session: fakeSession(), error: null }),
    })
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    await store.init()
    expect(store.isLoggedIn).toBe(true)

    emit(null) // SDK 抛无会话事件（token 过期 / 网络抖动）
    await vi.waitFor(() => expect(store.isLoggedIn).toBe(true))
    expect(store.userEmail).toBe('u@example.com')
  })

  it('抢救失败 → 落回登出', async () => {
    const { driver, emit } = makeDriver({
      onGetSession: async () => ({ session: fakeSession(), error: null }),
      onRefresh: async () => ({ session: null, error: { message: 'invalid_grant' } }),
    })
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    await store.init()
    expect(store.isLoggedIn).toBe(true)

    emit(null)
    await vi.waitFor(() => expect(store.isLoggedIn).toBe(false))
  })

  it('抢救时连不上服务端 → 保留登录态、不锁密钥；30 秒内再来一次也一样', async () => {
    let offline = false
    const down = { session: null, error: { message: 'Failed to fetch', code: 'unreachable' } }
    const { driver, calls, emit } = makeDriver({
      onGetSession: async () => (offline ? down : { session: fakeSession(), error: null }),
      onRefresh: async () => down,
    })
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    await store.init()
    const lock = vi.spyOn(useE2EStore(), 'lock')
    offline = true
    emit(null)
    await new Promise((r) => setTimeout(r, 10))
    emit(null) // 命中节流，走复查 getSession 的分支
    await new Promise((r) => setTimeout(r, 10))
    expect(calls).toContain('refreshSession')
    expect(store.isLoggedIn).toBe(true)
    expect(lock).not.toHaveBeenCalled()
  })

  it('抢救在途时用户主动退出 → 晚到的结果不把人登回来', async () => {
    let done!: (r: SessionResult) => void
    const { driver, emit } = makeDriver({
      onGetSession: async () => ({ session: fakeSession(), error: null }),
      onRefresh: () => new Promise((r) => { done = r }),
    })
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    await store.init()
    emit(null)
    await store.signOut()
    done({ session: fakeSession(), error: null })
    await new Promise((r) => setTimeout(r, 10))
    expect(store.isLoggedIn).toBe(false)
  })

  it('用户主动退出时不抢救（防用力过猛把人登回来）', async () => {
    const { driver, calls, emit } = makeDriver({
      onGetSession: async () => ({ session: fakeSession(), error: null }),
      onRefresh: async () => ({ session: fakeSession(), error: null }),
    })
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    await store.init()
    const ok = await store.signOut()
    expect(ok).toBe(true)
    emit(null)
    await new Promise((r) => setTimeout(r, 20))
    expect(store.isLoggedIn).toBe(false)
    expect(calls).not.toContain('refreshSession')
  })
})

// #38：init() 的 getSession 报错抢救必须与 recoverSession 共用 30s 节流/单飞，
// 防 SDK 紧接发无会话事件时二次刷新同一 refresh_token。
describe('init() 抢救与 recoverSession 共用节流（#38）', () => {
  it('init 抢救成功后紧接的无会话事件不再二次刷新', async () => {
    let refreshCount = 0
    const { driver, calls, emit } = makeDriver({
      onGetSession: async () => ({ session: null, error: { message: 'invalid jwt' } }),
      onRefresh: async () => {
        refreshCount++
        return { session: fakeSession(), error: null }
      },
    })
    __setAuthDriverForTest(driver)
    const store = useAuthStore()
    await store.init()
    expect(store.isLoggedIn).toBe(true)
    expect(refreshCount).toBe(1)
    // SDK 紧接着又发无会话事件：init 已登记 _lastRecoverAt，节流应挡住第二次刷新
    emit(null)
    await vi.waitFor(() => expect(store.isLoggedIn).toBe(false))
    expect(refreshCount).toBe(1)
    expect(calls.filter((c) => c === 'refreshSession')).toHaveLength(1)
  })
})
