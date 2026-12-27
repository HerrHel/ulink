import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

/**
 * S12 单测：OTP 客户端限流。
 * 模拟「连续错误 OTP → 触顶锁定」与「同邮箱发送冷却」两类行为。
 *
 * 策略：驱动层 fake 的 sendOtp / verifyOtp 按需返回 error，
 *      不打网络；断言 store 的冷却/锁定状态与按钮可见文案。
 */
// Supabase 退役 P2（2026-11-29）：本文件测的是 **auth store 的逻辑**，与后端形态无关。
// 原先把驱动钉在 createSupabaseAuthDriver() 上并 mock Supabase SDK，断言的是 Supabase 调用形状；
// 现改为驱动层 fake：断言 store 交给 AuthDriver 的参数，两种后端形态下语义一致。
// 各驱动自身的调用形状由 lib/authDriver*.test.ts 专项覆盖。
const drv = vi.hoisted(() => ({
  getSession: vi.fn(async () => ({ session: null as any, error: null as any })),
  refreshSession: vi.fn(async () => ({ session: null, error: { message: 'no refresh token' } })),
  onAuthStateChange: vi.fn((_cb: (s: any) => void) => {}),
  updateUserMeta: vi.fn(async (data: Record<string, unknown>) => ({ user: { id: 'u1', user_metadata: data } as any, error: null as any })),
  sendOtp: vi.fn(async (_email: string, _captcha?: string) => ({ error: null as any })),
  verifyOtp: vi.fn(async (_email: string, _token: string) => ({ error: null as any })),
  signInWithPassword: vi.fn(async () => ({ error: null })),
  sendPasswordReset: vi.fn(async () => ({ error: null })),
  confirmPasswordReset: vi.fn(async () => ({ error: null })),
  signOut: vi.fn(async () => ({ error: null as any })),
  signInWithOAuth: vi.fn(async (_provider: string, _redirectTo: string) => ({ error: null as any, url: undefined as string | undefined })),
  claimLegacyIdentity: vi.fn(async () => ({ claimed: false, reason: 'not_applicable', error: null })),
}))

vi.mock('../../lib/authDriver.js', async (importOriginal) => {
  const mod = await importOriginal<Record<string, any>>()
  return { ...mod, getAuthDriver: () => drv }
})

import { useAuthStore } from '../../stores/auth.js'
import { lockDurationFor, _isRateLimitError } from '../../stores/auth.js'
import { useExtPanelStore } from '../../stores/extPanel.js'

function makeVerifyFail() {
  ;(drv.verifyOtp as any).mockResolvedValue({
    error: { message: 'Token has expired or is invalid' },
  })
}
function makeVerifyOk() {
  ;(drv.verifyOtp as any).mockResolvedValue({ error: null })
}
function makeSendOk() {
  ;(drv.sendOtp as any).mockResolvedValue({ error: null })
}
function makeSendRateLimited() {
  ;(drv.sendOtp as any).mockResolvedValue({
    error: { message: 'For security reasons, you can only request once every 60 seconds' },
  })
}
function makeSendRateLimitedWithCode() {
  ;(drv.sendOtp as any).mockResolvedValue({
    error: { code: 'over_email_send_rate_limit', message: 'Email rate limit exceeded' },
  })
}
function makeSendInvalidEmail() {
  // 非限流类 error：邮箱格式错误。旧实现对任何 error 都施 60s 冷却，致一次邮箱输错被卡 60s。
  ;(drv.sendOtp as any).mockResolvedValue({
    error: { message: 'Unable to validate email address: invalid format' },
  })
}

describe('S12 OTP 限流 — useAuthStore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.clearAllMocks()
    makeSendOk()
    makeVerifyOk()
  })
  afterEach(() => vi.useRealTimers())

  it('sendOtp 成功后登记 60s 冷却，冷却中再次发送被拒', async () => {
    vi.useFakeTimers()
    const auth = useAuthStore()
    makeSendOk()

    const ok1 = await auth.sendOtp('a@x.com')
    expect(ok1).toBe(true)
    // 立即再发：冷却中
    const ok2 = await auth.sendOtp('a@x.com')
    expect(ok2).toBe(false)
    expect(auth.authError).toMatch(/60|秒/)
    // 只发了一次网络请求（第二次被本地冷却拦截）
    expect((drv.sendOtp as any)).toHaveBeenCalledTimes(1)

    // 推进 61s，冷却到期应可再发
    vi.advanceTimersByTime(61_000)
    makeSendOk()
    const ok3 = await auth.sendOtp('a@x.com')
    expect(ok3).toBe(true)
    expect((drv.sendOtp as any)).toHaveBeenCalledTimes(2)
  })

  it('verifyOtp 连续失败达 5 次触发 30s 锁定，锁定中拒绝且不再打网络', async () => {
    vi.useFakeTimers()
    const auth = useAuthStore()
    makeVerifyFail()

    // 1~4 次失败：不锁，但记计数
    for (let i = 0; i < 4; i++) {
      const ok = await auth.verifyOtp('a@x.com', '000000')
      expect(ok).toBe(false)
    }
    expect(auth.authError).toContain('验证码错误')
    // 第 5 次失败：触发锁定
    const ok5 = await auth.verifyOtp('a@x.com', '000000')
    expect(ok5).toBe(false)
    expect(auth.authError).toContain('锁定')
    expect(auth.verifyLockRemaining('a@x.com')).toBeGreaterThan(0)

    const callsBefore = (drv.verifyOtp as any).mock.calls.length
    // 锁定中再试：被本地拦截，不再打网络
    const ok6 = await auth.verifyOtp('a@x.com', '000000')
    expect(ok6).toBe(false)
    expect(auth.authError).toContain('验证失败次数过多')
    expect((drv.verifyOtp as any).mock.calls.length).toBe(callsBefore)

    // 推进 31s，锁到期应恢复网络调用
    vi.advanceTimersByTime(31_000)
    makeVerifyOk()
    const ok7 = await auth.verifyOtp('a@x.com', '123456')
    expect(ok7).toBe(true)
  })

  it('verifyOtp 重复触发锁后升级为 5min 硬锁（累计锁次数阶梯）', async () => {
    vi.useFakeTimers()
    const auth = useAuthStore()
    makeVerifyFail()

    // 第一轮：5 次失败 → 30s 锁
    for (let i = 0; i < 5; i++) await auth.verifyOtp('a@x.com', '000000')
    expect(auth.authError).toContain('锁定')
    expect(auth.authError).toContain('30 秒')
    let remain = auth.verifyLockRemaining('a@x.com')
    expect(remain).toBeGreaterThan(0)
    expect(remain).toBeLessThanOrEqual(30)

    // 推进过 30s 锁。ticker 每秒跑会清掉本轮失效计数，但累计锁次数保留
    vi.advanceTimersByTime(31_000)
    // 注意：store 用可变对象记录，ticker 清锁时会 reset rec.fails=0、lockUntil=0
    makeVerifyFail()
    // 第二轮：再 5 次失败 → 升级 5min 锁
    for (let i = 0; i < 5; i++) await auth.verifyOtp('a@x.com', '000000')
    expect(auth.authError).toContain('锁定')
    expect(auth.authError).toContain('5 分钟')
    remain = auth.verifyLockRemaining('a@x.com')
    expect(remain).toBeGreaterThan(200)  // 5min = 300s
  })

  it('verifyOtp 成功后清失败计数与锁', async () => {
    const auth = useAuthStore()
    makeVerifyFail()
    await auth.verifyOtp('a@x.com', '000000')
    await auth.verifyOtp('a@x.com', '000000')
    expect(auth.verifyLockRemaining('a@x.com')).toBe(0)  // 2 次未达锁

    makeVerifyOk()
    const ok = await auth.verifyOtp('a@x.com', '123456')
    expect(ok).toBe(true)
    // 成功后状态清零
    expect(auth.verifyLockRemaining('a@x.com')).toBe(0)
  })

  it('resetVerifyState 清掉某邮箱的失败计数与锁', async () => {
    vi.useFakeTimers()
    const auth = useAuthStore()
    makeVerifyFail()
    for (let i = 0; i < 5; i++) await auth.verifyOtp('a@x.com', '000000')  // 触发 30s 锁
    expect(auth.verifyLockRemaining('a@x.com')).toBeGreaterThan(0)

    auth.resetVerifyState('a@x.com')
    expect(auth.verifyLockRemaining('a@x.com')).toBe(0)
    // 锁清后可立即打网络
    makeVerifyOk()
    const ok = await auth.verifyOtp('a@x.com', '123456')
    expect(ok).toBe(true)
  })

  it('sendOtp 遇平台限流也登记本地冷却，避免短时重复触发', async () => {
    vi.useFakeTimers()
    const auth = useAuthStore()
    makeSendRateLimited()
    const ok = await auth.sendOtp('a@x.com')
    expect(ok).toBe(false)
    expect(auth.sendCooldownRemaining('a@x.com')).toBeGreaterThan(0)
    // 冷却中再发：被本地拦
    makeSendOk()
    const ok2 = await auth.sendOtp('a@x.com')
    expect(ok2).toBe(false)
  })

  it('不同邮箱互不影响限流状态', async () => {
    vi.useFakeTimers()
    const auth = useAuthStore()
    makeSendOk()
    await auth.sendOtp('a@x.com')
    // a 在冷却，b 不受影响
    expect(auth.sendCooldownRemaining('a@x.com')).toBeGreaterThan(0)
    expect(auth.sendCooldownRemaining('b@x.com')).toBe(0)
    const ok = await auth.sendOtp('b@x.com')
    expect(ok).toBe(true)
  })

  it('审计 R31：非限流类 error（邮箱格式错误）不施冷却，可立即重发', async () => {
    vi.useFakeTimers()
    const auth = useAuthStore()
    makeSendInvalidEmail()
    const ok1 = await auth.sendOtp('bad-email')
    expect(ok1).toBe(false)
    expect(auth.authError).toMatch(/validate email|format|invalid/i)
    // 非限流错误不登记冷却——用户改对邮箱后应能立即重发，不被卡 60s
    expect(auth.sendCooldownRemaining('bad-email')).toBe(0)
    // 立即改对邮箱重发：网络应被再次调用
    makeSendOk()
    const ok2 = await auth.sendOtp('good@x.com')
    expect(ok2).toBe(true)
    expect((drv.sendOtp as any)).toHaveBeenCalledTimes(2)
  })

  it('审计 R31：限流类 error（带 code）仍施 60s 冷却', async () => {
    vi.useFakeTimers()
    const auth = useAuthStore()
    makeSendRateLimitedWithCode()
    const ok = await auth.sendOtp('c@x.com')
    expect(ok).toBe(false)
    expect(auth.sendCooldownRemaining('c@x.com')).toBeGreaterThan(0)
    // 冷却中再发被本地拦
    makeSendOk()
    const ok2 = await auth.sendOtp('c@x.com')
    expect(ok2).toBe(false)
  })
})

/**
 * 审计 R31 / S12 限流纯函数护栏。
 * 锁定阶梯 lockDurationFor 与限流判定 _isRateLimitError 是 sendOtp 验证逻辑核心，
 * 此前仅经端到端 mock supabase 间接覆盖；这里直锁契约，防止限流语义漂移。
 */
describe('auth 限流纯函数护栏 — lockDurationFor / _isRateLimitError', () => {
  describe('lockDurationFor：锁定阶梯升级', () => {
    it('首次触发锁（locksBefore=0）→ 30s', () => {
      const r = lockDurationFor(0)
      expect(r.lockMs).toBe(30_000)
      expect(r.label).toBe('30 秒')
    })

    it('累计 1 次锁（locksBefore=1）→ 升级 5min', () => {
      const r = lockDurationFor(1)
      expect(r.lockMs).toBe(300_000)
      expect(r.label).toBe('5 分钟')
    })

    it('累计 ≥2 次锁仍为 5min（阶梯封顶，非无限升级）', () => {
      const r2 = lockDurationFor(2)
      const r5 = lockDurationFor(5)
      expect(r2.lockMs).toBe(300_000)
      expect(r2.label).toBe('5 分钟')
      expect(r5.lockMs).toBe(300_000)
      expect(r5.label).toBe('5 分钟')
    })

    it('边界：负数 locksBefore 视为 0 档（非 ≥1）→ 30s', () => {
      // rec.locks - 1 理论非负，但护栏锁定负入参仍应走 30s 分支不抛错
      const r = lockDurationFor(-1)
      expect(r.lockMs).toBe(30_000)
    })
  })

  describe('_isRateLimitError：限流类 error 判定', () => {
    it('null / undefined → false（不入冷却）', () => {
      expect(_isRateLimitError(null)).toBe(false)
      expect(_isRateLimitError(undefined)).toBe(false)
    })

    it('空对象 / 无 code 无 message → false', () => {
      expect(_isRateLimitError({})).toBe(false)
      expect(_isRateLimitError({ code: undefined, message: undefined })).toBe(false)
    })

    it('code 命中 RATE_LIMIT_CODES（精确）→ true', () => {
      // 四个限流 code 逐个锁——漂移任一会回归「任何 error 都施冷却」
      expect(_isRateLimitError({ code: 'over_email_send_rate_limit' })).toBe(true)
      expect(_isRateLimitError({ code: 'rate_limit_exceeded' })).toBe(true)
      expect(_isRateLimitError({ code: 'email_rate_limit_exceeded' })).toBe(true)
      expect(_isRateLimitError({ code: 'email_not_allowed_rate_limited' })).toBe(true)
    })

    it('code 大小写不敏感（大写仍命中）→ true', () => {
      // 实测锁定 toLowerCase 行为：上端 error code 未必规范小写
      expect(_isRateLimitError({ code: 'OVER_EMAIL_SEND_RATE_LIMIT' })).toBe(true)
      expect(_isRateLimitError({ code: 'Rate_Limit_Exceeded' })).toBe(true)
    })

    it('非限流 code → false（不误伤普通 error）', () => {
      // signup_disabled / invalid email / 网络错误等不该施冷却
      expect(_isRateLimitError({ code: 'signup_disabled' })).toBe(false)
      expect(_isRateLimitError({ code: 'invalid_credentials' })).toBe(false)
      expect(_isRateLimitError({ code: 'unknown_code' })).toBe(false)
    })

    it('message 命中限流措辞（旧 SDK 仅 message）→ true', () => {
      // gotrue 经典限流文案
      expect(
        _isRateLimitError({ message: 'For security reasons, you can only request once every 60 seconds' }),
      ).toBe(true)
      expect(_isRateLimitError({ message: 'too many requests' })).toBe(true)
      expect(_isRateLimitError({ message: 'too many emails' })).toBe(true)
    })

    it('message 中文限流措辞（稍候/过频繁/频繁）→ true', () => {
      expect(_isRateLimitError({ message: '请求过于频繁，请稍候再试' })).toBe(true)
      expect(_isRateLimitError({ message: '操作过频繁' })).toBe(true)
      expect(_isRateLimitError({ message: '访问频繁，请稍候' })).toBe(true)
    })

    it('message 含 rate-limit 各分隔变体（空格/下划线/连字符）→ true', () => {
      expect(_isRateLimitError({ message: 'rate limit reached' })).toBe(true)
      expect(_isRateLimitError({ message: 'rate_limit reached' })).toBe(true)
      expect(_isRateLimitError({ message: 'rate-limit reached' })).toBe(true)
      expect(_isRateLimitError({ message: 'ratelimit reached' })).toBe(true)
    })

    it('非限流 message → false', () => {
      // 邮箱格式错误 / signup 禁用 / 网络错误文案不得误判为限流
      expect(_isRateLimitError({ message: 'Unable to validate email address: invalid format' })).toBe(false)
      expect(_isRateLimitError({ message: 'Signup disabled' })).toBe(false)
      expect(_isRateLimitError({ message: 'Network request failed' })).toBe(false)
      expect(_isRateLimitError({ message: 'Token has expired or is invalid' })).toBe(false)
    })

    it('code 优先于 message：code 限流命中即使 message 空也 true；code 非限流但 message 限流仍 true', () => {
      // 双通道或关系——任一命中即施冷却
      expect(_isRateLimitError({ code: 'over_email_send_rate_limit', message: '' })).toBe(true)
      expect(_isRateLimitError({ code: 'signup_disabled', message: 'too many requests' })).toBe(true)
    })

    it('code 为非 string（number/object）→ 不抛错，仅看 message', () => {
      // error.code 类型不可控时的兜底，护栏锁定非 string code 不参与判定。
      // 运行时 supabase error.code 可能是非 string 值，用 as any 模拟运行时形态。
      expect(_isRateLimitError({ code: 123 as any, message: 'rate limit' })).toBe(true)
      expect(_isRateLimitError({ code: 123 as any, message: 'normal error' })).toBe(false)
      expect(_isRateLimitError({ code: { x: 1 } as any, message: 'ok' })).toBe(false)
    })
  })

  describe('用户个性化资料 (Profile) — useAuthStore', () => {
    beforeEach(() => {
      localStorage.clear()
      setActivePinia(createPinia())
      vi.clearAllMocks()
    })

    it('未设置自定义昵称时，displayName 优先读取 user_metadata，兜底取邮箱前缀', () => {
      const auth = useAuthStore()
      expect(auth.displayName).toBe('')

      // 仅有邮箱
      auth.user = { id: 'u1', email: 'alice@example.com' } as any
      expect(auth.displayName).toBe('alice')

      // user_metadata 存在 display_name
      auth.user = {
        id: 'u1',
        email: 'alice@example.com',
        user_metadata: { display_name: '爱丽丝' },
      } as any
      expect(auth.displayName).toBe('爱丽丝')
    })

    it('也能读 CloudBase 的字段名（nickName / avatarUrl）：重登后不再退回默认', async () => {
      const auth = useAuthStore()
      auth.user = {
        id: 'u1',
        email: 'alice@example.com',
        user_metadata: { nickName: '爱丽丝', avatarUrl: '🦊' },
      } as any
      expect(auth.displayName).toBe('爱丽丝')
      expect(auth.avatar).toBe('🦊')

      // 顶层字段（SDK 的 IUserInfo.name / displayName）同样认
      auth.user = { id: 'u1', email: 'alice@example.com', name: '爱丽丝', user_metadata: {} } as any
      expect(auth.displayName).toBe('爱丽丝')
    })

    it('设置自定义昵称后，displayName 优先使用自定义昵称', async () => {
      const auth = useAuthStore()
      auth.user = {
        id: 'u1',
        email: 'alice@example.com',
        user_metadata: { display_name: '爱丽丝' },
      } as any

      await auth.updateProfile({ nickname: '极客小明' })
      expect(auth.displayName).toBe('极客小明')
      expect(localStorage.getItem('lv_user_nickname')).toBe('极客小明')
    })

    it('updateProfile 支持设置与清除头像 Emoji，并同步更新', async () => {
      const auth = useAuthStore()
      auth.user = { id: 'u1', email: 'alice@example.com' } as any

      expect(auth.avatar).toBe('')
      await auth.updateProfile({ avatar: '🚀' })
      expect(auth.avatar).toBe('🚀')
      expect(localStorage.getItem('lv_user_avatar')).toBe('🚀')
      expect(drv.updateUserMeta).toHaveBeenCalledWith({ avatar: '🚀' })

      // 清空头像（恢复默认渐变）
      await auth.updateProfile({ avatar: '' })
      expect(auth.avatar).toBe('')
      expect(localStorage.getItem('lv_user_avatar')).toBeNull()
    })

    it('signOut 会清空自定义昵称和头像，防止换号残留', async () => {
      const auth = useAuthStore()
      auth.user = { id: 'u1', email: 'alice@example.com' } as any
      await auth.updateProfile({ nickname: '测试用户', avatar: '🦊' })

      expect(auth.displayName).toBe('测试用户')
      expect(auth.avatar).toBe('🦊')

      await auth.signOut()
      expect(auth.customNickname).toBe('')
      expect(auth.customAvatar).toBe('')
      expect(localStorage.getItem('lv_user_nickname')).toBeNull()
      expect(localStorage.getItem('lv_user_avatar')).toBeNull()
    })
  })

  describe('signInWithOAuth 与验证码人机验证参数', () => {
    it('sendOtp 携带 captchaToken 时原样交给驱动', async () => {
      const auth = useAuthStore()
      ;(drv.sendOtp as any).mockResolvedValue({ error: null })
      const ok = await auth.sendOtp('test@example.com', 'captcha-token-123')
      expect(ok).toBe(true)
      expect(drv.sendOtp).toHaveBeenCalledWith('test@example.com', 'captcha-token-123')
    })

    it('signInWithOAuth 成功调用驱动对应 provider，回跳地址指向 /app', async () => {
      const auth = useAuthStore()
      ;(drv.signInWithOAuth as any).mockResolvedValue({ url: 'https://auth.provider.com', error: null })
      const ok = await auth.signInWithOAuth('github')
      expect(ok).toBe(true)
      expect(auth.authError).toBeNull()
      expect(drv.signInWithOAuth).toHaveBeenCalledWith('github', expect.stringContaining('/app'))
    })

    it('signInWithOAuth 失败时写入 authError 并返回 false', async () => {
      const auth = useAuthStore()
      ;(drv.signInWithOAuth as any).mockResolvedValue({ error: { message: 'OAuth provider error' } })
      const ok = await auth.signInWithOAuth('google')
      expect(ok).toBe(false)
      expect(auth.authError).toBe('OAuth provider error')
    })

    describe('扩展侧边栏（被 iframe 嵌入）', () => {
      afterEach(() => vi.restoreAllMocks())

      it('授权页在新标签页打开：点击时同步开空白页，拿到地址后再导航，侧边栏本身不跳转', async () => {
        useExtPanelStore().active = true
        const popup = { location: { href: '' }, opener: {} as unknown, close: vi.fn() }
        const open = vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
        const before = window.location.href
        ;(drv.signInWithOAuth as any).mockResolvedValue({ url: 'https://github.com/login/oauth/authorize?x=1', error: null })
        const p = useAuthStore().signInWithOAuth('github')
        // 第一个 await 之前就已打开（仍在用户点击里，不会被当弹窗拦截）
        expect(open).toHaveBeenCalledWith('about:blank', '_blank')
        expect(await p).toBe(true)
        expect(popup.location.href).toBe('https://github.com/login/oauth/authorize?x=1')
        expect(popup.opener).toBeNull()
        expect(window.location.href).toBe(before)
      })

      it('驱动报错时关掉刚开的空白页', async () => {
        useExtPanelStore().active = true
        const popup = { location: { href: '' }, opener: null, close: vi.fn() }
        vi.spyOn(window, 'open').mockReturnValue(popup as unknown as Window)
        ;(drv.signInWithOAuth as any).mockResolvedValue({ error: { message: 'nope' } })
        expect(await useAuthStore().signInWithOAuth('google')).toBe(false)
        expect(popup.close).toHaveBeenCalled()
      })

      it('普通网页（非侧边栏）不开新标签页', async () => {
        const open = vi.spyOn(window, 'open')
        ;(drv.signInWithOAuth as any).mockResolvedValue({ error: { message: 'stop before navigating' } })
        await useAuthStore().signInWithOAuth('github')
        expect(open).not.toHaveBeenCalled()
      })
    })
  })
})

// #45：云端 updateUserMeta 失败不再 return true（否则调用方无条件弹「已保存」，
// 换设备资料退回默认值）。
describe('updateProfile 云端失败返回 false（#45）', () => {
  it('updateUserMeta 返回 error 时 updateProfile 返回 false', async () => {
    const auth = useAuthStore()
    auth.user = { id: 'u1', email: 'alice@example.com' } as any
    ;(drv.updateUserMeta as any).mockResolvedValue({ user: null, error: { message: 'cloud down' } })
    const ok = await auth.updateProfile({ nickname: 'X' })
    expect(ok).toBe(false)
  })

  it('updateUserMeta 抛异常时 updateProfile 返回 false', async () => {
    const auth = useAuthStore()
    auth.user = { id: 'u1', email: 'alice@example.com' } as any
    ;(drv.updateUserMeta as any).mockRejectedValue(new Error('network'))
    const ok = await auth.updateProfile({ nickname: 'Y' })
    expect(ok).toBe(false)
  })
})

describe('其他设备改过的昵称 / 头像自动更新（refreshProfile）', () => {
  const fetchUser = vi.fn()
  const cloudUser = (nickName: string, avatarUrl = '', id = 'u1') => ({ id, email: 'a@b.com', user_metadata: { nickName, avatarUrl } })
  let auth: ReturnType<typeof useAuthStore>
  const again = async () => { vi.setSystemTime(Date.now() + 61_000); await auth.refreshProfile() }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] })
    localStorage.clear()
    localStorage.setItem('lv_data_owner', 'u1')
    setActivePinia(createPinia())
    vi.clearAllMocks()
    fetchUser.mockReset()
    ;(drv as any).fetchUser = fetchUser
    drv.updateUserMeta.mockImplementation(async (d) => ({ user: cloudUser(String(d.display_name ?? ''), String(d.avatar ?? '')) as any, error: null }))
    auth = useAuthStore()
    auth.user = cloudUser('旧名', '🦊') as any
  })
  afterEach(() => { vi.useRealTimers(); delete (drv as any).fetchUser })

  it('其他设备改了昵称和头像：本机跟着更新并落盘', async () => {
    await auth.updateProfile({ nickname: '旧名', avatar: '🦊' })
    fetchUser.mockResolvedValue(cloudUser('新名', '🚀'))
    await auth.refreshProfile()
    expect([auth.displayName, auth.avatar]).toEqual(['新名', '🚀'])
    expect(localStorage.getItem('lv_user_nickname')).toBe('新名')
    expect(localStorage.getItem('lv_user_avatar')).toBe('🚀')
  })

  it('旧版本留下的资料（没有云端记录）：云端有值就更新，云端没有就保留本机的', async () => {
    localStorage.setItem('lv_user_nickname', '旧名')
    localStorage.setItem('lv_user_avatar', '🦊')
    setActivePinia(createPinia())
    auth = useAuthStore()
    auth.user = cloudUser('旧名') as any
    fetchUser.mockResolvedValue(cloudUser('新名'))
    await auth.refreshProfile()
    expect([auth.displayName, auth.avatar]).toEqual(['新名', '🦊'])
  })

  it('其他设备恢复了默认：本机也恢复默认', async () => {
    await auth.updateProfile({ nickname: '旧名', avatar: '🦊' })
    fetchUser.mockResolvedValue(cloudUser('', ''))
    await auth.refreshProfile()
    expect([auth.displayName, auth.avatar]).toEqual(['a', ''])
  })

  it('平台没收下的头像、保存失败的昵称：云端没变就不盖掉本机的', async () => {
    await auth.updateProfile({ nickname: '旧名', avatar: '🦊' })
    drv.updateUserMeta.mockResolvedValueOnce({ user: cloudUser('旧名', '🦊') as any, error: null })
    await auth.updateProfile({ avatar: '🚀' })
    drv.updateUserMeta.mockResolvedValueOnce({ user: null as any, error: { message: 'x' } })
    await auth.updateProfile({ nickname: '没存上' })
    fetchUser.mockResolvedValue(cloudUser('旧名', '🦊'))
    await auth.refreshProfile()
    expect([auth.displayName, auth.avatar]).toEqual(['没存上', '🚀'])
  })

  it('核对期间本机保存了新昵称：丢弃过时结果', async () => {
    let done!: (u: unknown) => void
    fetchUser.mockReturnValue(new Promise(r => { done = r }))
    const p = auth.refreshProfile()
    await vi.waitFor(() => expect(fetchUser).toHaveBeenCalled())
    await auth.updateProfile({ nickname: '刚改的' })
    done(cloudUser('更早的'))
    await p
    expect(auth.displayName).toBe('刚改的')
  })

  it('核对期间退出或换号：不把旧账号的资料写回来', async () => {
    let done!: (u: unknown) => void
    fetchUser.mockReturnValue(new Promise(r => { done = r }))
    const p = auth.refreshProfile()
    await vi.waitFor(() => expect(fetchUser).toHaveBeenCalled())
    await auth.signOut()
    done(cloudUser('新名'))
    await p
    expect(auth.displayName).toBe('')
    expect(localStorage.getItem('lv_user_nickname')).toBeNull()
    expect(localStorage.getItem('lv_user_nickname_cloud')).toBeNull()
  })

  it('本机数据属于别的账号：只改显示，不动对方落盘的资料', async () => {
    localStorage.setItem('lv_data_owner', 'other')
    localStorage.setItem('lv_user_nickname', '对方')
    fetchUser.mockResolvedValue(cloudUser('新名'))
    await auth.refreshProfile()
    expect(auth.displayName).toBe('新名')
    expect(localStorage.getItem('lv_user_nickname')).toBe('对方')
  })

  it('一分钟内只查一次；离线和取不到时不动', async () => {
    await auth.updateProfile({ nickname: '旧名' })
    fetchUser.mockResolvedValue(null)
    await auth.refreshProfile()
    await auth.refreshProfile()
    expect(fetchUser).toHaveBeenCalledTimes(1)
    expect(auth.displayName).toBe('旧名')
    const spy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false)
    await again()
    expect(fetchUser).toHaveBeenCalledTimes(1)
    spy.mockRestore()
    await auth.refreshProfile() // 离线那次不占用间隔
    expect(fetchUser).toHaveBeenCalledTimes(2)
  })

  it('同一浏览器另一个标签页改了昵称：本页也跟上', async () => {
    await auth.updateProfile({ nickname: '旧名' })
    localStorage.setItem('lv_user_nickname', '新名')
    localStorage.setItem('lv_user_nickname_cloud', '新名')
    fetchUser.mockResolvedValue(cloudUser('新名'))
    await auth.refreshProfile()
    expect(auth.displayName).toBe('新名')
  })
})
