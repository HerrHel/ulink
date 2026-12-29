/**
 * authDriver — 登录驱动层（CloudBase 身份认证）
 *
 * 目的：让 `stores/auth.ts` 不直接依赖身份 SDK，改由驱动提供统一接口。
 *
 * 驱动内部要**按邮箱暂存** sendOtp 拿到的闭包：CloudBase 的 `signInWithOtp` 返回的 `data`
 * 上挂一个 `data.verifyOtp({ token })` 闭包，messageId 已绑在里面；直接调独立的
 * `auth.verifyOtp({ token })` 会报 `messageId is required`。
 *
 * 2026-11-29（Supabase 退役 P3-d，docs/SUPABASE_RETIREMENT.md）：删除 createSupabaseAuthDriver
 * 与 getApiToken 末尾的 supabase.auth 兜底；Session / User 改为本文件自有的 AuthSession / AuthUser，
 * 不再依赖 @supabase/supabase-js 的类型。
 */
import { getCbAuth, getCbDb, ensureCbReady, onCbReady } from './cloudbase.js'
import { CB_SDK_LOAD_FAILED, isCredentialsFresh, parseExpiresAtMs } from './cbCredentials.js'

/**
 * 登录用户。字段沿用历史 supabase-js 形状（上层 displayName / avatar 读 user_metadata），
 * CloudBase 用户资料经 mapSession 补齐 user_metadata 后在驱动边界内转成这个形状。
 */
export interface AuthUser {
  id: string
  email?: string
  // 元数据由用户资料透传，键不固定（nickname / avatar_url / 历史 display_name 等）
  user_metadata: Record<string, any>
  created_at?: string
  [key: string]: unknown
}

/** 登录会话。CloudBase 令牌字段是 accessToken，历史形状是 access_token，两种都可能出现。 */
export interface AuthSession {
  access_token?: string
  refresh_token?: string
  accessToken?: string
  expires_at?: number
  user: AuthUser
  [key: string]: unknown
}

export interface AuthErrorLike {
  message: string
  code?: string
}

export interface AuthDriver {
  /** 读取当前会话；未登录时 session 为 null */
  getSession(): Promise<{ session: AuthSession | null; error: AuthErrorLike | null }>
  /**
   * 用本地 refresh_token 换一对新凭证。
   *
   * 为什么需要它：CloudBase 的 `getSession()` 只读本地凭证（`getCredentials()` 不比较
   * `expires_at`），真正会刷新的是 `getUser(true)`；而 `getSession` 内部调的是
   * `getUser(false)`。于是 access token（约 2h）过期后，一次页面刷新就会拿到 401 →
   * 前端判定未登录并显示「自己退出了登录」，其实 refresh_token 还活着。
   * 启动与「会话消失」时先走这里，能把这一类掉登录彻底消掉。
   *
   * 失败（refresh_token 真过期 / 已被轮换）时返回 error，调用方按未登录处理。
   */
  refreshSession(): Promise<{ session: AuthSession | null; error: AuthErrorLike | null }>
  /** 订阅登录态变化；只回传 session，订阅/退订细节留在驱动内 */
  onAuthStateChange(cb: (session: AuthSession | null) => void): void
  /** 向云端重取当前用户的完整资料（getSession 只读 SDK 的本机缓存，看不到其他设备的修改） */
  fetchUser?(): Promise<AuthUser | null>
  /** 更新用户元数据（昵称/头像） */
  updateUserMeta(data: Record<string, unknown>): Promise<{ user: AuthUser | null; error: AuthErrorLike | null }>
  /** 发送邮箱验证码 */
  sendOtp(email: string, captchaToken?: string): Promise<{ error: AuthErrorLike | null }>
  /** 校验邮箱验证码 */
  verifyOtp(email: string, token: string): Promise<{ error: AuthErrorLike | null }>
  /** 邮箱 + 密码登录 */
  signInWithPassword(email: string, password: string): Promise<{ error: AuthErrorLike | null }>
  /** 发送找回/设置密码的验证码（老用户首次设密码也走这条） */
  sendPasswordReset(email: string): Promise<{ error: AuthErrorLike | null }>
  /** 用验证码 + 新密码完成密码设置 */
  confirmPasswordReset(email: string, code: string, newPassword: string): Promise<{ error: AuthErrorLike | null }>
  /** 退出登录 */
  signOut(): Promise<{ error: AuthErrorLike | null }>
  /** 第三方登录：返回需要跳转的 URL（拿不到 URL 的驱动自行跳转并返回空） */
  signInWithOAuth(provider: string, redirectTo: string): Promise<{ error: AuthErrorLike | null; url?: string }>
  /**
   * 认领老身份：把历史数据从 Supabase 时代的 uuid 迁到当前 CloudBase sub。
   * 只在 CloudBase 后端有意义；Supabase 分支直接返回 not_applicable。
   */
  claimLegacyIdentity(): Promise<{
    claimed: boolean
    reason?: string
    moved?: Record<string, number>
    error: AuthErrorLike | null
  }>
}

// ── CloudBase 驱动 ──

/** CloudBase auth 里本项目用到的方法（只声明表面，避免依赖 SDK 内部类型） */
interface CbAuthLike {
  getSession?: () => Promise<{ data?: { session?: unknown; user?: unknown } | null; error?: AuthErrorLike | null }>
  /** 取当前用户完整资料（登录返回的 session.user 可能只有最小字段） */
  getUser?: () => Promise<{ data?: { user?: unknown } | null; error?: AuthErrorLike | null }>
  onAuthStateChange?: (cb: (event: string, session: unknown) => void) => unknown
  /** CloudBase 收扁平字段（nickname / avatar_url…），不是 Supabase 的 { data } 包装 */
  updateUser?: (arg: Record<string, unknown>) => Promise<{
    data?: { user?: unknown } | null
    error?: AuthErrorLike | null
  }>
  signInWithPassword?: (arg: { email: string; password: string }) => Promise<{
    data?: unknown
    error?: AuthErrorLike | null
  }>
  resetPasswordForEmail?: (email: string) => Promise<{
    data?: {
      /** 闭包：拿到用户输入的验证码后调它改密 */
      updateUser?: (arg: { nonce: string; password: string }) => Promise<{ error?: AuthErrorLike | null }>
    } | null
    error?: AuthErrorLike | null
  }>
  signInWithOtp?: (arg: Record<string, unknown>) => Promise<{
    data?: { verifyOtp?: (arg: { token: string }) => Promise<{ error?: AuthErrorLike | null }> } | null
    error?: AuthErrorLike | null
  }>
  signOut?: () => Promise<{ error?: AuthErrorLike | null }>
  /** 用 refresh_token 换新凭证（SDK 暴露的公开方法，不会自动被 getSession 调用） */
  refreshSession?: (refreshToken?: string) => Promise<{
    data?: { session?: unknown; user?: unknown } | null
    error?: AuthErrorLike | null
  }>
  signInWithOAuth?: (arg: Record<string, unknown>) => Promise<{
    data?: { url?: string } | null
    error?: AuthErrorLike | null
  }>
}

/**
 * CloudBase 的 session/user 字段不全（没有 user_metadata 等）。
 * 这里补一个空的 user_metadata，让上层 `displayName` 等逻辑不因缺字段而崩。
 * 双重断言集中在驱动边界内，不向上层扩散。
 */
function mapSession(raw: unknown): AuthSession | null {
  if (!raw || typeof raw !== 'object') return null
  const rec = raw as Record<string, unknown>
  // 情况 1：raw 是标准 session 对象，内部含有 user 字段
  if (rec.user && typeof rec.user === 'object') {
    const u = rec.user as Record<string, unknown>
    return {
      ...rec,
      user: { ...u, user_metadata: (u.user_metadata as Record<string, unknown>) ?? {} },
    } as unknown as AuthSession
  }
  // 情况 2：raw 直接是 user 对象（含有 id、sub 或 email）
  if (rec.id || rec.sub || rec.email) {
    return {
      user: { ...rec, user_metadata: (rec.user_metadata as Record<string, unknown>) ?? {} },
    } as unknown as AuthSession
  }
  return null
}

/**
 * user 里是否已带昵称/头像（Supabase 与 CloudBase 两套字段名都算）。
 * 登录返回的 user 可能只有最小字段，缺资料时上层会退回「邮箱前缀 + 默认头像」。
 */
function _hasProfileFields(u: unknown): boolean {
  if (!u || typeof u !== 'object') return false
  const rec = u as Record<string, unknown>
  const meta = (rec.user_metadata && typeof rec.user_metadata === 'object' ? rec.user_metadata : {}) as Record<string, unknown>
  const hit = (o: Record<string, unknown>, keys: string[]) =>
    keys.some((k) => typeof o[k] === 'string' && (o[k] as string).trim())
  return (
    hit(meta, ['display_name', 'nickname', 'nickName', 'name', 'avatar', 'avatarUrl', 'avatar_url', 'picture']) ||
    hit(rec, ['displayName', 'name', 'avatarUrl', 'avatar_url'])
  )
}

/** 可注入的 CloudBase auth 表面，便于单测；不传则用真实客户端 */
export function createCloudBaseAuthDriver(
  injected?: CbAuthLike,
  injectedDb?: { rpc: <T>(name: string) => Promise<{ data: T | null; error: AuthErrorLike | null }> },
): AuthDriver {
  // 内存暂存验证码闭包，附带时间戳做 TTL 防泄漏
  interface PendingItem<T> { fn: T; ts: number }
  const PENDING_TTL_MS = 10 * 60 * 1000
  const pending = new Map<string, PendingItem<(arg: { token: string }) => Promise<{ error?: AuthErrorLike | null }>>>()
  const resetPending = new Map<
    string,
    PendingItem<(arg: { nonce: string; password: string }) => Promise<{ error?: AuthErrorLike | null }>>
  >()
  let _authGen = 0
  /** 上一次已建立会话的 userId：仅 SIGNED_IN 且 userId 变化才算「切号」 */
  let _lastAuthUserId = ''
  /** 同实例内 refreshSession 并发单飞 */
  let _refreshInFlight: Promise<{ session: AuthSession | null; error: AuthErrorLike | null }> | null = null

  function sweepExpired<T>(map: Map<string, PendingItem<T>>) {
    const now = Date.now()
    for (const [k, v] of map.entries()) {
      if (now - v.ts > PENDING_TTL_MS) map.delete(k)
    }
  }

  const auth = () => {
    try {
      return injected ?? (typeof getCbAuth === 'function' ? (getCbAuth() as CbAuthLike | null) : null)
    } catch {
      return null
    }
  }

  let _loadFailed = false
  /** SDK 未就绪时等它加载；写成 `auth() ?? (await loadAuth(), auth())`，已就绪时保持同步调用 */
  const loadAuth = async (): Promise<void> => {
    try {
      await ensureCbReady()
      _loadFailed = false
    } catch {
      _loadFailed = true
    }
  }
  /** 拿不到 auth 时的错误：区分「没下载到 SDK」与「未配置」，前者不能当成未登录 */
  const unavailable = (message = 'CloudBase 未配置'): AuthErrorLike =>
    _loadFailed ? { message: '网络异常，登录组件加载失败，请稍后重试', code: CB_SDK_LOAD_FAILED } : { message }

  return {
    async getSession() {
      const a = auth() ?? (await loadAuth(), auth())
      if (!a?.getSession) return { session: null, error: unavailable() }
      try {
        const { data, error } = await a.getSession()
        if (error) return { session: null, error }
        if (!data) return { session: null, error: null }
        if (data.session) {
          const s = { ...(data.session as Record<string, unknown>) }
          if (!s.user && data.user) s.user = data.user
          return { session: mapSession(s), error: null }
        }
        if (data.user) {
          return { session: mapSession(data.user), error: null }
        }
        return { session: null, error: null }
      } catch (err: unknown) {
        return { session: null, error: { message: (err as Error)?.message || '获取会话失败' } }
      }
    },

    async refreshSession() {
      if (_refreshInFlight) return _refreshInFlight
      _refreshInFlight = (async () => {
        const a = auth() ?? (await loadAuth(), auth())
        if (!a?.refreshSession) return { session: null, error: unavailable() }
        try {
          const { data, error } = await a.refreshSession()
          if (error) return { session: null, error }
          if (!data) return { session: null, error: null }
          // 与 getSession 同形状：session 优先，缺 user 时用 data.user 补
          const raw = data.session
            ? { ...(data.session as Record<string, unknown>) }
            : data.user
              ? { ...(data.user as Record<string, unknown>) }
              : null
          if (!raw) return { session: null, error: null }
          if (!raw.user && data.user) raw.user = data.user
          // 刷新成功意味着换了一对凭证：递增代次，作废在途的旧 getUser 回写
          _authGen++
          return { session: mapSession(raw), error: null }
        } catch (err: unknown) {
          return { session: null, error: { message: (err as Error)?.message || '刷新会话失败' } }
        }
      })().finally(() => { _refreshInFlight = null })
      return _refreshInFlight
    },

    onAuthStateChange(cb) {
      let latest: AuthSession | null = null
      const subscribe = () => auth()?.onAuthStateChange?.((event, session) => {
        const mapped = latest = mapSession(session)
        const nextUserId = (mapped?.user?.id as string | undefined) ?? ''
        // 仅在登出 / 切号时作废旧代次；TOKEN_REFRESHED 只是 token 轮换，
        // 不该作废在途的 getUser() 资料补全（否则昵称/头像退回默认）。
        // refreshSession()/signOut() 各自内部已递增代次。
        const isSignOut = event === 'SIGNED_OUT'
        const isAccountSwitch = event === 'SIGNED_IN' && !!_lastAuthUserId && !!nextUserId && nextUserId !== _lastAuthUserId
        if (isSignOut || isAccountSwitch) _authGen++
        if (nextUserId) _lastAuthUserId = nextUserId
        const curGen = _authGen
        // 先同步交付，保持「回调即事件」的原有契约
        cb(mapped)
        // 刚登录时 session 里的 user 可能只带最小字段（没有昵称/头像）：再补一次
        // getUser() 把完整资料捞回来，否则上层 displayName 会退回邮箱前缀、头像退回默认，
        // 看起来像「登录到了别人的默认账号」。取不到就不做事，不影响登录。
        if (event !== 'SIGNED_IN' || !mapped?.user || _hasProfileFields(mapped.user)) return
        const a = auth()
        Promise.resolve(a?.getUser?.())
          .then((res) => {
            // 防竞态：若在 getUser 挂起期间发生登出/切号，丢弃过期返回，防回写已登出会话
            if (curGen !== _authGen) return
            const full = res?.data?.user
            if (!full) return
            // 只换用户资料，令牌与过期时间沿用最近一次事件的：丢了过期时间，到期前的主动续期就停了
            const withProfile = mapSession({ ...latest, user: full })
            if (withProfile?.user) cb(withProfile)
          })
          .catch(() => { /* 补全失败保持首帧结果 */ })
      })
      // SDK 还没下载到时，等它就绪再订阅（例如启动时断网、之后联网才加载成功）
      if (auth()) subscribe()
      else {
        try { onCbReady(subscribe) } catch { /* 测试替身未提供 */ }
      }
    },

    async fetchUser() {
      try {
        // 请求失败时 SDK 会退回本机缓存而不报错：拿到的就是上次见过的资料，上层比对后不会有动作
        return mapSession({ user: (await auth()?.getUser?.())?.data?.user })?.user ?? null
      } catch {
        return null
      }
    },

    async updateUserMeta(data) {
      const a = auth() ?? (await loadAuth(), auth())
      if (!a?.updateUser) return { user: null, error: unavailable() }
      // CloudBase 的用户资料字段是 nickname / avatar_url（Supabase 时期叫 display_name / avatar），
      // 且 updateUser 收的是**扁平对象**而非 `{ data }` 包装（见 SDK 的 UpdateUserReq = UserAttributes）。
      // 照 Supabase 的键名透传会被平台忽略：资料根本写不进云端，退出重登或换设备后
      // （登出会清掉本地昵称/头像缓存）就退回「邮箱前缀 + 默认头像」。
      const req: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(data)) {
        if (k === 'display_name') req.nickname = v
        else if (k === 'avatar') req.avatar_url = v
        else req[k] = v
      }
      try {
        let { data: updated, error } = await a.updateUser(req)
        // 本项目的「头像」是 emoji 而不是 URL。若平台对 avatar_url 做格式校验而拒掉，
        // 退一步只写昵称——总比整次保存失败、名字也丢了强。
        if (error && 'avatar_url' in req) {
          delete req.avatar_url
          ;({ data: updated, error } = await a.updateUser(req))
        }
        const u = updated?.user as Record<string, unknown> | undefined
        return {
          user: u ? ({ ...u, user_metadata: u.user_metadata ?? {} } as unknown as AuthUser) : null,
          error: error ?? null,
        }
      } catch (err: unknown) {
        return { user: null, error: { message: (err as Error)?.message || '更新资料失败' } }
      }
    },

    async sendOtp(email, captchaToken) {
      const a = auth() ?? (await loadAuth(), auth())
      if (!a?.signInWithOtp) return { error: unavailable() }
      const arg: Record<string, unknown> = { email }
      if (captchaToken) arg.options = { captchaToken }
      try {
        const { data, error } = await a.signInWithOtp(arg)
        if (!error && typeof data?.verifyOtp === 'function') {
          sweepExpired(pending)
          pending.set(email.trim().toLowerCase(), { fn: data.verifyOtp, ts: Date.now() })
        }
        return { error: error ?? null }
      } catch (err: unknown) {
        return { error: { message: (err as Error)?.message || '发送验证码失败' } }
      }
    },

    async verifyOtp(email, token) {
      const norm = email.trim().toLowerCase()
      const item = pending.get(norm)
      if (!item || (Date.now() - item.ts > PENDING_TTL_MS)) {
        if (item) pending.delete(norm)
        return { error: { message: '验证码已失效，请重新获取' } }
      }
      try {
        const { error } = await item.fn({ token })
        if (!error) pending.delete(norm)
        return { error: error ?? null }
      } catch (err: unknown) {
        return { error: { message: (err as Error)?.message || '验证码校验失败' } }
      }
    },

    async signOut() {
      _authGen++
      const a = auth() ?? (await loadAuth(), auth())
      if (!a?.signOut) return { error: _loadFailed ? unavailable() : null }
      pending.clear()
      resetPending.clear()
      try {
        const { error } = await a.signOut()
        return { error: error ?? null }
      } catch (err: unknown) {
        return { error: { message: (err as Error)?.message || '退出登录失败' } }
      }
    },

    async signInWithPassword(email, password) {
      const a = auth() ?? (await loadAuth(), auth())
      if (!a?.signInWithPassword) return { error: unavailable() }
      try {
        const { error } = await a.signInWithPassword({ email, password })
        return { error: error ?? null }
      } catch (err: unknown) {
        return { error: { message: (err as Error)?.message || '登录失败' } }
      }
    },

    async sendPasswordReset(email) {
      const a = auth() ?? (await loadAuth(), auth())
      if (!a?.resetPasswordForEmail) return { error: unavailable() }
      try {
        const { data, error } = await a.resetPasswordForEmail(email)
        // CloudBase 把「改密」做成了返回 data 上的闭包（与 signInWithOtp/verifyOtp 同款），
        // 必须存起来等用户输完验证码再用
        if (!error && typeof data?.updateUser === 'function') {
          sweepExpired(resetPending)
          resetPending.set(email.trim().toLowerCase(), { fn: data.updateUser, ts: Date.now() })
        }
        return { error: error ?? null }
      } catch (err: unknown) {
        return { error: { message: (err as Error)?.message || '发送重置邮件失败' } }
      }
    },

    async confirmPasswordReset(email, code, newPassword) {
      const norm = email.trim().toLowerCase()
      const item = resetPending.get(norm)
      if (!item || (Date.now() - item.ts > PENDING_TTL_MS)) {
        if (item) resetPending.delete(norm)
        return { error: { message: '验证码已失效，请重新获取' } }
      }
      try {
        const { error } = await item.fn({ nonce: code, password: newPassword })
        if (!error) resetPending.delete(norm)
        return { error: error ?? null }
      } catch (err: unknown) {
        return { error: { message: (err as Error)?.message || '设置密码失败' } }
      }
    },

    async signInWithOAuth(provider, redirectTo) {
      const a = auth() ?? (await loadAuth(), auth())
      if (!a?.signInWithOAuth) return { error: unavailable('CloudBase 暂不支持该第三方登录') }
      try {
        const { data, error } = await a.signInWithOAuth({ provider, options: { redirectTo } })
        return { error: error ?? null, url: data?.url ?? undefined }
      } catch (err: unknown) {
        return { error: { message: (err as Error)?.message || '第三方登录失败' } }
      }
    },

    async claimLegacyIdentity() {
      const db = injectedDb ?? getCbDb()
      try {
        const r = await db.rpc<{
          claimed?: boolean
          reason?: string
          moved?: Record<string, number>
        }>('claim_legacy_identity')
        if (r.error) return { claimed: false, error: r.error }
        const payload = (r.data || {}) as { claimed?: boolean; reason?: string; moved?: Record<string, number> }
        return {
          claimed: Boolean(payload.claimed),
          reason: payload.reason,
          moved: payload.moved,
          error: null,
        }
      } catch (err: unknown) {
        return { claimed: false, error: { message: (err as Error)?.message || '认领身份失败' } }
      }
    },
  }
}

// ── 选择 ──

let _driver: AuthDriver | null = null

/** 惰性创建 CloudBase 驱动（测试可 __setAuthDriverForTest 注入） */
export function getAuthDriver(): AuthDriver {
  if (!_driver) {
    _driver = createCloudBaseAuthDriver()
  }
  return _driver
}

/** 测试专用：清空惰性单例 / 注入自定义驱动 */
export function __setAuthDriverForTest(driver: AuthDriver | null): void {
  _driver = driver
}

/**
 * 取 HTTP 直调用的 Bearer token（统一入口：读 CloudBase js-sdk 登录态 session.accessToken）。
 * 历史教训：曾有调用方绕过驱动直接读旧 Supabase 客户端的会话，永远为空，
 * usePayment/useRedeem 因此静默拿不到 token（「暂无可购买的套餐」的根因）——一律走这里。
 */
// ── getApiToken 刷新节流 / 并发单飞（模块级，跨请求共享）──
// AI 流式会在极短时间内并发多个请求；若各自发现「无会话」就各自 refreshSession，
// 会用同一 refresh_token 并发轮换，互相把凭证挤掉。30s 节流 + 同一时刻只发一个请求。
const API_TOKEN_REFRESH_THROTTLE_MS = 30_000
let _lastApiTokenRefreshAt = 0
let _apiTokenRefreshInFlight: Promise<AuthSession | null> | null = null

/** 节流 + 单飞地抢救一次会话；被节流时直接返回 null，不发请求。 */
async function _refreshForApiToken(driver: AuthDriver): Promise<AuthSession | null> {
  if (_apiTokenRefreshInFlight) return _apiTokenRefreshInFlight
  if (Date.now() - _lastApiTokenRefreshAt < API_TOKEN_REFRESH_THROTTLE_MS) return null
  _lastApiTokenRefreshAt = Date.now()
  _apiTokenRefreshInFlight = (async () => {
    try {
      const { session } = await driver.refreshSession()
      return session ?? null
    } catch {
      return null
    } finally {
      _apiTokenRefreshInFlight = null
    }
  })()
  return _apiTokenRefreshInFlight
}

export async function getApiToken(): Promise<string> {
  try {
    const driver = getAuthDriver()
    const { session: initial, error } = await driver.getSession()
    let session = initial
    const hasExpiringToken = Boolean(
      session &&
      parseExpiresAtMs(session.expires_at) !== null &&
      !isCredentialsFresh(session, 15_000),
    )
    // 仅在「有凭证但 getSession 读不到（返回 error / 过期）」或令牌即将过期时才抢救刷新；
    // 纯未登录（无 session 且无 error）不发任何刷新请求。
    if (((!session && error && error.code !== CB_SDK_LOAD_FAILED) || hasExpiringToken) && typeof driver.refreshSession === 'function') {
      const refreshed = await _refreshForApiToken(driver)
      if (refreshed) session = refreshed
    }
    if (session) {
      const rec = session as unknown as Record<string, unknown>
      const tok = String(rec.accessToken ?? rec.access_token ?? '')
      if (tok) return tok
    }
    return ''
  } catch {
    return ''
  }
}
