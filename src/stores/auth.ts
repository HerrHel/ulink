import { ref, computed } from 'vue'
import { defineStore } from 'pinia'
import { getAuthDriver, type AuthDriver } from '../lib/authDriver.js'
import { CB_SDK_LOAD_FAILED, isCredentialsFresh, isTransientAuthError, parseExpiresAtMs } from '../lib/cbCredentials.js'
import { dbRpc } from '../lib/dbApi.js'
import { t } from '../i18n/index.js'
import { useE2EStore } from './e2e.js'
import { useVaultStore } from './vault.js'
import { safeGetItem, safeSetItem, safeRemoveItem } from '../lib/storageSafe.js'
import type { AuthUser, AuthSession } from '../lib/authDriver.js'
import { clearAbusePasses } from '../lib/abuseGate.js'
import { useExtPanelStore } from './extPanel.js'
import { isSyncAllowedFor } from '../lib/dataOwner.js'

export const K_CUSTOM_NICKNAME = 'lv_user_nickname'
export const K_CUSTOM_AVATAR = 'lv_user_avatar'
/** 上述键加此后缀：上次见到的云端值，据此分辨「其他设备改过」与「本机的值没存上云」 */
const CLOUD = '_cloud'
/** 向云端核对昵称 / 头像的最短间隔 */
const PROFILE_REFRESH_MS = 60_000
/** 本机上次处于登录态的标记：登录组件下载完之前，靠它区分「正在恢复登录」与「访客」（只影响显示） */
export const K_SESSION_HINT = 'lv_session_hint'

// 跨账号隔离不在这里做：本地数据的归属账号与按账号分仓见 lib/dataOwner.ts
// （旧版一次性的 lv_account_switched 标记已由其迁移逻辑接管并清除）。

/**
 * 读取用户资料时要同时认 Supabase 与 CloudBase 两套字段名。
 *
 * Supabase 时期资料写在 `user_metadata.display_name` / `user_metadata.avatar`；
 * CloudBase 的用户模型用的是 `nickname` / `avatarUrl`（SDK 的 user_metadata 里是
 * 驼峰 `nickName` / `avatarUrl`，顶层还有 `name` / `displayName`）。
 * 只认 Supabase 那套的后果：换设备或退出重登后（登出会清掉本地昵称缓存）读不到
 * 云端资料，名字退回邮箱前缀、头像退回默认。
 */
type LooseUser = Record<string, unknown> & { user_metadata?: Record<string, unknown> | null }

function _pickStr(src: Record<string, unknown> | null | undefined, keys: readonly string[]): string {
  if (!src) return ''
  for (const k of keys) {
    const v = src[k]
    if (typeof v === 'string' && v.trim()) return v.trim()
  }
  return ''
}

/** 云端昵称：metadata 多套键名 → 用户顶层字段 */
export function _metaDisplayName(u: AuthUser | null): string {
  if (!u) return ''
  const loose = u as unknown as LooseUser
  return _pickStr(loose.user_metadata, ['display_name', 'nickname', 'nickName', 'name'])
    || _pickStr(loose, ['displayName', 'name'])
}

/** 云端头像：metadata 多套键名 → 用户顶层字段 */
export function _metaAvatar(u: AuthUser | null): string {
  if (!u) return ''
  const loose = u as unknown as LooseUser
  return _pickStr(loose.user_metadata, ['avatar', 'avatarUrl', 'avatar_url', 'picture'])
    || _pickStr(loose, ['avatarUrl', 'avatar_url'])
}

/**
 * S12：OTP 客户端前置限流。
 *
 * 后端 Supabase Auth 有平台级速率限制，但客户端无前置防护时：
 *  - verifyOtp 的 6 位数字空间小，可被穷举
 *  - sendOtp 无本地节流，可频繁重发造成邮件轰炸 / 触发平台限流误伤正常登录
 *
 * 本 store 在客户端补充两层防护（纯内存，重启 App 即重置；后端限流仍为最终兜底）：
 *  - sendOtp：同邮箱 60s 冷却，冷却中拒绝并提示剩余秒数
 *  - verifyOtp：失败计数 + 指数退避，达阈值锁定（5 次锁 30s，10 次锁 5min），
 *    锁定中拒绝并提示剩余时间
 *
 * 关键安全语义：锁定/冷却判定必须在「发起网络请求之前」完成，否则穷举者可
 * 无视前端锁继续高速打后端的 verifyOtp。故 sendOtp/verifyOtp 先查锁再发请求。
 */

/** 单邮箱限流记录 */
interface LimitRecord {
  /** 当前轮连续失败次数（成功或锁到期后重置） */
  fails: number
  /** 累计被锁次数（用于阶梯升级惩罚） */
  locks: number
  /** 当前锁定到期时间戳（ms）；0 表示未锁 */
  lockUntil: number
  /** sendOtp 冷却到期时间戳（ms） */
  sendUntil: number
}

/** sendOtp 同邮箱发送冷却（60s） */
const SEND_COOLDOWN_MS = 60_000
/**
 * 锁定阶梯：按「累计已被锁次数」升级惩罚。
 * - 首次触发锁（locks==0→1）：30s
 * - 累计 ≥2 次锁（说明锁到期后仍继续穷举）：5min
 * 设计前提：单轮连续失败 5 次即锁，锁期内拒绝新请求（穷举者无法在锁内继续推进计数）；
 * 锁到期清掉当前轮计数，但保留累计锁次数以决定下次锁时长。
 */
export function lockDurationFor(locksBefore: number): { lockMs: number; label: string } {
  return locksBefore >= 1
    ? { lockMs: 300_000, label: '5 分钟' }
    : { lockMs: 30_000, label: '30 秒' }
}
const FAILS_PER_LOCK = 5

/**
 * 审计 R31：判定 Supabase Auth sendOtp 的 error 是否为「限流类」。
 *
 * 旧实现对**任何**平台 error（含网络错误、邮箱格式错误、signup_disabled 等）都施
 * 60s 发送冷却——用户因一次网络抖动或输错邮箱就被卡 60s 才能重发。
 *
 * 仅「限流类」error 才该登记本地冷却（防短时重复触发平台限流）。非限流类 error
 * 让用户立即重试（修对邮箱、等网络恢复即可），不该施加冷却。
 *
 * Supabase gotrue 限流 error：优先看 error.code（新 SDK 带 `over_email_send_rate_limit`「
 * 等 rate-limit code），兜底看 message 特征短语（旧 SDK 仅 message，如
 * 'For security reasons, you can only request once every 60 seconds'）。
 * message 匹配保守——只命中明确的限流措辞，避免误伤普通 error。
 */
const RATE_LIMIT_CODES = new Set([
  'over_email_send_rate_limit',
  'rate_limit_exceeded',
  'email_rate_limit_exceeded',
  'email_not_allowed_rate_limited',
])
const RATE_LIMIT_MSG_RE = /(?:rate[ _-]?limit|once every\s+\d+\s+second|too many (?:requests|emails?)|稍候|过频繁|频繁)/i

export function _isRateLimitError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false
  const code = typeof error.code === 'string' ? error.code.toLowerCase() : ''
  if (code && RATE_LIMIT_CODES.has(code)) return true
  const msg = typeof error.message === 'string' ? error.message : ''
  return RATE_LIMIT_MSG_RE.test(msg)
}

export const useAuthStore = defineStore('auth', () => {
  const user = ref<AuthUser | null>(null)
  const session = ref<AuthSession | null>(null)
  const loading = ref(true)
  /** 登录组件没下载到（弱网 / 断网）：登录态未知，由 registerAuthRecoverListeners 定时重试 */
  const sdkUnavailable = ref(false)
  const authError = ref<string | null>(null)
  const authModalOpen = ref(false)

  // S12 限流状态（按邮箱维度，纯内存）
  const limits = ref<Map<string, LimitRecord>>(new Map())
  // 倒计时显示（让模板可读「请稍候 Xs」）
  const cooldownTick = ref(Date.now())
  let _ticker: ReturnType<typeof setInterval> | null = null

  const isLoggedIn = computed(() => !!user.value)

  const hadSession = ref(safeGetItem(K_SESSION_HINT) === '1')
  function _setSessionHint(on: boolean) {
    if (hadSession.value === on) return
    hadSession.value = on
    if (on) safeSetItem(K_SESSION_HINT, '1')
    else safeRemoveItem(K_SESSION_HINT)
  }
  /** 本机登录过、登录态还没查清：入口显示「正在恢复登录…」而不是「登录账号」 */
  const isRestoring = computed(() =>
    !user.value && hadSession.value && (loading.value || sdkUnavailable.value))
  const userEmail = computed(() => user.value?.email || '')

  // 用户个性化资料（昵称与头像 Emoji/图标）
  const customNickname = ref<string>(safeGetItem(K_CUSTOM_NICKNAME) || '')
  const customAvatar = ref<string>(safeGetItem(K_CUSTOM_AVATAR) || '')

  /** 显示昵称：自定义昵称 > 云端资料（Supabase / CloudBase 两套字段名） > 邮箱前缀 > '' */
  const displayName = computed(() => {
    if (customNickname.value.trim()) return customNickname.value.trim()
    const metaName = _metaDisplayName(user.value)
    if (metaName) return metaName
    const email = userEmail.value
    if (email) {
      const prefix = email.split('@')[0]
      return prefix || email
    }
    return ''
  })

  /** 显示头像 Emoji/标识：自定义头像 > 云端资料（Supabase / CloudBase 两套字段名） > '' */
  const avatar = computed(() => {
    if (customAvatar.value.trim()) return customAvatar.value.trim()
    return _metaAvatar(user.value)
  })

  /** 两项资料的处理方式相同：显示值、落盘键、云端字段的读法、保存时的入参名与上传键名 */
  const PROFILE = [
    { cur: customNickname, key: K_CUSTOM_NICKNAME, read: _metaDisplayName, arg: 'nickname', field: 'display_name' },
    { cur: customAvatar, key: K_CUSTOM_AVATAR, read: _metaAvatar, arg: 'avatar', field: 'avatar' },
  ] as const
  function _store(key: string, v: string) {
    if (v) safeSetItem(key, v)
    else safeRemoveItem(key)
  }

  /** 登录/会话恢复时把云端资料落到本地缓存，避免下次登出后彻底丢失 */
  function _syncFromMetadata(u: AuthUser | null) {
    if (!u) return
    // 换仓前本机还是上一个账号的现场：此时落盘会随现场收进对方的分仓，换回去就显示成别人的昵称。
    // 只更新内存（连同上一个账号留在内存里的一起换掉），换仓重载后会再走一遍落盘。
    const persist = isSyncAllowedFor(u.id)
    for (const { cur, key, read } of PROFILE) {
      if (!persist) cur.value = ''
      const cloud = read(u)
      if (!cloud || cur.value) continue
      cur.value = cloud
      if (persist) {
        _store(key, cloud)
        safeSetItem(key + CLOUD, cloud)
      }
    }
  }

  let _profileSaving = 0
  let _profileRev = 0
  let _profileCheckedAt = 0
  /** 取其他设备改过的昵称 / 头像（启动、切回窗口、恢复联网时调用；规则见 profileRefresh.ts） */
  async function refreshProfile(): Promise<void> {
    const uid = user.value?.id
    if (!uid || navigator.onLine === false || Date.now() - _profileCheckedAt < PROFILE_REFRESH_MS) return
    _profileCheckedAt = Date.now()
    const rev = _profileRev
    const { pullProfile } = await import('./profileRefresh.js')
    await pullProfile({
      uid, user, session, fields: PROFILE, cloudSuffix: CLOUD,
      fetchUser: async () => getAuthDriver().fetchUser?.(),
      ownsLocal: () => isSyncAllowedFor(uid),
      current: () => user.value?.id === uid && !_manualSignOut && !_profileSaving && rev === _profileRev,
    })
  }

  function _ensureTicker() {
    if (_ticker) return
    _ticker = setInterval(() => {
      cooldownTick.value = Date.now()
      const now = Date.now()
      for (const rec of limits.value.values()) {
        if (rec.lockUntil && rec.lockUntil <= now) {
          // 锁到期：重置当前轮失败计数，但保留累计锁次数（用于阶梯升级）
          rec.fails = 0
          rec.lockUntil = 0
        }
        if (rec.sendUntil && rec.sendUntil <= now) rec.sendUntil = 0
      }
      // 全部冷却/锁到期则停表
      const allIdle = [...limits.value.values()].every(r => !r.lockUntil && !r.sendUntil)
      if (allIdle) {
        _stopTicker()
      }
    }, 1000)
  }

  function _stopTicker() {
    if (_ticker) {
      clearInterval(_ticker)
      _ticker = null
    }
  }

  function _normEmail(email: string): string {
    return (email || '').trim().toLowerCase()
  }

  function _rec(email: string): LimitRecord {
    const norm = _normEmail(email)
    let r = limits.value.get(norm)
    if (!r) {
      r = { fails: 0, locks: 0, lockUntil: 0, sendUntil: 0 }
      limits.value.set(norm, r)
    }
    return r
  }

  /** 当前该邮箱的发送冷却剩余秒数（0 表示可发） */
  function sendCooldownRemaining(email: string): number {
    const rec = limits.value.get(_normEmail(email))
    if (!rec || !rec.sendUntil) return 0
    return Math.max(0, Math.ceil((rec.sendUntil - cooldownTick.value) / 1000))
  }

  /** 当前该邮箱的验证锁定剩余秒数（0 表示未锁） */
  function verifyLockRemaining(email: string): number {
    const rec = limits.value.get(_normEmail(email))
    if (!rec || !rec.lockUntil) return 0
    return Math.max(0, Math.ceil((rec.lockUntil - cooldownTick.value) / 1000))
  }

  /** 用户主动点「退出登录」时置位：期间收到的无会话事件不抢救，直接走登出收尾 */
  let _manualSignOut = false
  /** 抢救进行中标记：避免一次登出事件触发多次 refresh 造成并发轮换 */
  let _recovering = false
  /** 上次抢救时间：30s 内不重复抢救，防 SDK 反复发无会话事件造成刷新死循环 */
  let _lastRecoverAt = 0
  const RECOVER_THROTTLE_MS = 30_000
  /** 主动续期窗口：在 access_token 到期前 5 分钟静默刷新 */
  const PROACTIVE_REFRESH_MARGIN_MS = 5 * 60 * 1000
  const MIN_PROACTIVE_DELAY_MS = 10_000
  const MAX_TIMEOUT_MS = 2_147_483_647
  let _proactiveTimer: ReturnType<typeof setTimeout> | null = null
  let _ensureFreshInFlight: Promise<boolean> | null = null

  function _clearProactiveTimer() {
    if (_proactiveTimer) {
      clearTimeout(_proactiveTimer)
      _proactiveTimer = null
    }
  }

  function _scheduleProactiveRefresh(s: AuthSession | null) {
    _clearProactiveTimer()
    if (!s?.user || _manualSignOut) return
    const expMs = parseExpiresAtMs(s.expires_at)
    if (expMs === null) return
    const delay = Math.min(
      MAX_TIMEOUT_MS,
      Math.max(MIN_PROACTIVE_DELAY_MS, expMs - PROACTIVE_REFRESH_MARGIN_MS - Date.now()),
    )
    _proactiveTimer = setTimeout(() => {
      _proactiveTimer = null
      void ensureFreshSession()
    }, delay)
  }

  /**
   * 单一入口写登录态：敏感密钥上锁收在这里，
   * 避免「抢救成功」和「真登出」两条路径漏掉其中一步。
   */
  function applySession(s: AuthSession | null) {
    const prevUser = user.value
    session.value = s
    user.value = s?.user ?? null
    // 匿名通行证属于「匿名身份」：登录、登出、换号都作废，不跨身份复用
    if ((prevUser?.id ?? null) !== (user.value?.id ?? null)) clearAbusePasses()
    if (prevUser && !s?.user) {
      // 会话过期或远端登出：立即锁定 E2E 与 Vault 敏感解密密钥
      try { useE2EStore().lock() } catch { /* ignore */ }
      try { useVaultStore().lock() } catch { /* ignore */ }
    }
    if (user.value) _setSessionHint(true)
    _syncFromMetadata(user.value)
    _scheduleProactiveRefresh(s)
  }

  /**
   * 会话抢救刷新（单一入口）：30s 节流 + 并发单飞，供 init() 的「getSession 报错抢救」
   * 与运行中「无会话」事件的 recoverSession() 共用。两条路径若各自裸调
   * refreshSession，会用同一 refresh_token 二次刷新、互相把凭证挤掉。
   * 被节流 / 在途 / 驱动不支持时跳过，不发请求。
   */
  type RecoverRefreshResult = {
    session: AuthSession | null
    reason: 'ok' | 'inflight' | 'throttled' | 'no-driver'
    /** 没刷成只因连不上，登录是否有效未知 */
    transient?: boolean
  }
  async function _recoverRefresh(driver: AuthDriver): Promise<RecoverRefreshResult> {
    if (typeof driver.refreshSession !== 'function') return { session: null, reason: 'no-driver' }
    if (_recovering) return { session: null, reason: 'inflight' }
    if (Date.now() - _lastRecoverAt < RECOVER_THROTTLE_MS) return { session: null, reason: 'throttled' }
    _lastRecoverAt = Date.now()
    _recovering = true
    try {
      const { session: refreshed, error } = await driver.refreshSession()
      return { session: refreshed ?? null, reason: 'ok', transient: isTransientAuthError(error) }
    } catch {
      return { session: null, reason: 'ok' }
    } finally {
      _recovering = false
    }
  }

  /**
   * 会话「消失」时的抢救：先拿 refresh_token 换新凭证，成功则原地恢复登录态。
   *
   * 为什么需要：CloudBase 的 getSession 只读本地凭证、不比较 expires_at，
   * 内部调的 getUser(false) 也不 refresh。access token（约 2h）一过期，
   * 页面刷新就会拿到 401 → 判定未登录，而 refresh_token 其实还活着。
   * 失败（refresh_token 真过期 / 已被多标签轮换挤掉）才按未登录处理。
   */
  async function recoverSession(driver: AuthDriver) {
    if (typeof driver.refreshSession !== 'function') {
      // 驱动未实现刷新（测试替身 / 未来第三方实现）：无法抢救，按登出处理。
      // 放在第一个 await 之前，保证同步路径与改造前行为一致。
      applySession(null)
      return
    }
    const uid = user.value?.id
    /** 等待期间用户主动退出或换了账号：这次抢救的结果作废 */
    const stale = () => _manualSignOut || user.value?.id !== uid
    const { session: refreshed, reason, transient } = await _recoverRefresh(driver)
    // 连不上时保留登录态：联网 / 切回窗口 / 到期前会再试（ensureFreshSession）
    if (reason === 'inflight' || transient || stale()) return
    if (reason === 'throttled') {
      // 刚抢救过又被判定无会话：先复查本地是否已有有效会话（如另一标签或刚完成的那次刷新），
      // 确实没有才落定为登出。
      try {
        const { session: current, error } = await driver.getSession()
        if (stale() || isTransientAuthError(error)) return
        if (current?.user) {
          applySession(current)
          return
        }
      } catch { /* ignore */ }
      applySession(null)
      return
    }
    if (refreshed?.user) {
      applySession(refreshed)
      return
    }
    applySession(null)
  }

  /**
   * 主动续期 / 断网恢复抢救（供定时续期、联网恢复与切回前台调用）：
   * - 已登录且临近过期（或已过期）：先复查存储是否已被其他标签刷新，未刷新则静默刷新（网络失败不清登录态）
   * - 未登录（如启动时断网导致 init 失败）：仅当本地仍存有凭证且 getSession 命中/报错时才尝试恢复，纯游客零请求
   */
  function ensureFreshSession(): Promise<boolean> {
    if (_manualSignOut) return Promise.resolve(false)
    if (_ensureFreshInFlight) return _ensureFreshInFlight
    _ensureFreshInFlight = (async (): Promise<boolean> => {
      const driver = getAuthDriver()
      if (user.value) {
        const expMs = parseExpiresAtMs(session.value?.expires_at)
        if (expMs !== null && expMs - Date.now() > PROACTIVE_REFRESH_MARGIN_MS) {
          return false
        }
        try {
          const { session: current } = await driver.getSession()
          if (_manualSignOut) return false
          if (current?.user && isCredentialsFresh(current, PROACTIVE_REFRESH_MARGIN_MS)) {
            applySession(current)
            return true
          }
        } catch { /* 继续尝试刷新 */ }
        const { session: refreshed } = await _recoverRefresh(driver)
        if (!_manualSignOut && refreshed?.user) {
          applySession(refreshed)
          return true
        }
        return false
      }

      try {
        const { session: current, error: currentErr } = await driver.getSession()
        sdkUnavailable.value = currentErr?.code === CB_SDK_LOAD_FAILED
        if (_manualSignOut || sdkUnavailable.value) return false
        if (current?.user) {
          applySession(current)
          return true
        }
        if (currentErr) {
          const { session: refreshed } = await _recoverRefresh(driver)
          if (!_manualSignOut && refreshed?.user) {
            applySession(refreshed)
            return true
          }
        }
      } catch { /* 恢复失败静默保留当前态 */ }
      return false
    })().finally(() => {
      _ensureFreshInFlight = null
    })
    return _ensureFreshInFlight
  }

  async function init() {
    loading.value = true
    const driver = getAuthDriver()
    let { session: initial, error: sessionError } = await driver.getSession()
    const initialExpiring = Boolean(
      initial &&
      parseExpiresAtMs(initial.expires_at) !== null &&
      !isCredentialsFresh(initial, 15_000),
    )
    // 同上：access token 过期时 getSession 返回 error 而 refresh_token 仍有效。
    // 此前这里丢弃 error 直接当未登录（表现为「自己退出登录」），先抢救一次再判定。
    // 没下载到登录组件时刷新也必然失败，且会白白占用抢救节流窗口，跳过。
    sdkUnavailable.value = sessionError?.code === CB_SDK_LOAD_FAILED
    if ((!initial && sessionError && !sdkUnavailable.value) || initialExpiring) {
      // 与 recoverSession 复用同一节流/单飞入口：init 的抢救也登记时间戳，
      // 防 SDK 紧接发无会话事件时二次刷新同一 refresh_token。
      const { session: refreshed } = await _recoverRefresh(driver)
      if (refreshed) initial = refreshed
    }
    session.value = initial
    user.value = initial?.user ?? null
    // 只有明确查到「没有会话」才清标记；出错时登录态未知，留着
    if (user.value) _setSessionHint(true)
    else if (!sessionError) _setSessionHint(false)
    _syncFromMetadata(user.value)
    _scheduleProactiveRefresh(initial)
    loading.value = false

    driver.onAuthStateChange((s) => {
      // 「从有用户变无用户」不一定真的登出：access token 过期、刷新令牌被轮换挤掉、
      // 网络抖动都会抛一次无会话事件。先抢救；用户主动退出时不抢救。
      if (user.value && !s?.user && !_manualSignOut) {
        void recoverSession(driver)
        return
      }
      applySession(s)
    })
  }

  async function updateProfile(data: { nickname?: string; avatar?: string }): Promise<boolean> {
    const updates: Record<string, unknown> = {}
    const edited = PROFILE.filter(({ arg }) => data[arg] !== undefined)
    for (const { cur, key, arg, field } of edited) {
      const v = data[arg]!.trim()
      cur.value = v
      _store(key, v)
      updates[field] = v
    }

    if (user.value) {
      _profileRev++
      _profileSaving++
      try {
        const { user: updatedUser, error } = await getAuthDriver().updateUserMeta(updates)
        if (error) {
          console.warn('[auth] updateUser metadata failed:', error)
          return false
        }
        if (updatedUser) {
          user.value = updatedUser
          if (session.value) session.value.user = updatedUser
          for (const { key, read } of edited) safeSetItem(key + CLOUD, read(updatedUser))
        }
      } catch (err) {
        console.warn('[auth] updateUser metadata error:', err)
        return false
      } finally {
        _profileSaving--
      }
    }
    return true
  }

  async function sendOtp(email: string, captchaToken?: string): Promise<boolean> {
    authError.value = null
    _ensureTicker()
    // S12：发送冷却判定（发请求前）
    const remain = sendCooldownRemaining(email)
    if (remain > 0) {
      authError.value = t('modal.auth.cooldownError', { n: remain })
      return false
    }
    const { error } = await getAuthDriver().sendOtp(email, captchaToken)
    if (error) {
      // 审计 R31：仅「限流类」error 登记本地冷却——避免短时重复触发平台限流。
      // 非限流类（网络错误/邮箱格式错误/signup_disabled 等）不施冷却，让用户立即重试。
      // 旧实现对任何 error 都设 sendUntil，致一次网络抖动或邮箱输错也卡 60s。
      if (_isRateLimitError(error)) {
        const rec = _rec(email)
        rec.sendUntil = Date.now() + SEND_COOLDOWN_MS
        _ensureTicker()
      }
      authError.value = error.message
      return false
    }
    // 发送成功：登记冷却
    const rec = _rec(email)
    rec.sendUntil = Date.now() + SEND_COOLDOWN_MS
    _ensureTicker()
    return true
  }

  /**
   * 审计事件上报（fire-and-forget）：兑现《安全评估自评估报告》
   * 「操作日志：登录等操作留痕」的承诺，落服务端 audit_log 表。
   * 失败静默——审计失败不能阻断登录；未登录时服务端也会拒绝。
   */
  function _auditEvent(action: string): void {
    // 双重防御：dbRpc 可能同步抛错（驱动未就绪/后端未配置），审计失败绝不阻断登录
    try {
      void Promise.resolve(dbRpc('audit_log_event', { p_action: action })).catch(() => undefined)
    } catch {
      /* 静默 */
    }
  }

  async function verifyOtp(email: string, token: string): Promise<boolean> {
    authError.value = null
    _ensureTicker()
    // S12：锁定判定（发请求前，阻断穷举）
    const lockRemain = verifyLockRemaining(email)
    if (lockRemain > 0) {
      authError.value = t('modal.auth.lockError', { n: lockRemain })
      return false
    }
    const { error } = await getAuthDriver().verifyOtp(email, token)
    if (error) {
      const rec = _rec(email)
      rec.fails += 1
      if (rec.fails >= FAILS_PER_LOCK) {
        // 触发锁定：按累计锁次数升级时长
        rec.locks += 1
        const { lockMs, label } = lockDurationFor(rec.locks - 1)
        rec.lockUntil = Date.now() + lockMs
        rec.fails = 0
        authError.value = t('modal.auth.verifyLockedDuration', { label })
      } else {
        // 未达锁定阈值：仅提示失败（不暴露具体次数防节奏探测）
        authError.value = t('modal.auth.verifyCodeError')
      }
      _ensureTicker()
      return false
    }
    // 验证成功：清整条记录
    limits.value.delete(_normEmail(email))
    _auditEvent('login')
    return true
  }

  /** 重新发送时清掉该邮箱的失败计数与锁（让用户有重置机会）；累计锁次数也清零 */
  function resetVerifyState(email: string) {
    limits.value.delete(_normEmail(email))
  }

  /** 密码强度：CloudBase 要求 8~32 位且同时含字母与数字（平台侧同规则，这里先拦一道） */
  function _validatePassword(pw: string): string | null {
    if (pw.length < 8 || pw.length > 32) return t('modal.auth.passwordLengthRule')
    if (!/[A-Za-z]/.test(pw) || !/\d/.test(pw)) return t('modal.auth.passwordCharsRule')
    return null
  }

  /**
   * 邮箱 + 密码登录。
   *
   * 老用户（历史上全是验证码注册）没有密码，此时后端会返回凭据错误——无法从 error 里
   * 可靠区分「密码错」和「还没设过密码」，所以统一给出「先去验证码登录、登录后设密码」的引导语。
   * 失败计数与锁定复用验证码那套（同一账号的凭据尝试共享配额）。
   */
  async function signInWithPassword(email: string, password: string): Promise<boolean> {
    authError.value = null
    _ensureTicker()
    const lockRemain = verifyLockRemaining(email)
    if (lockRemain > 0) {
      authError.value = t('modal.auth.tryTooManySeconds', { n: lockRemain })
      return false
    }
    const { error } = await getAuthDriver().signInWithPassword(email, password)
    if (error) {
      const rec = _rec(email)
      rec.fails += 1
      if (rec.fails >= FAILS_PER_LOCK) {
        rec.locks += 1
        const { lockMs, label } = lockDurationFor(rec.locks - 1)
        rec.lockUntil = Date.now() + lockMs
        rec.fails = 0
        authError.value = t('modal.auth.tryTooManyLocked', { label })
      } else {
        authError.value = t('modal.auth.passwordWrongGuide')
      }
      _ensureTicker()
      return false
    }
    limits.value.delete(_normEmail(email))
    _auditEvent('login_password')
    return true
  }

  /**
   * 用「邮箱验证码 + 新密码」完成密码设置（老用户从验证码迁到密码的唯一路径）。
   *
   * CloudBase 的 `updateUser` 明确拒绝 password 参数，必须走 resetPasswordForEmail
   * 的验证码流程；Supabase 侧则是 verifyOtp(recovery) + updateUser，由驱动屏蔽差异。
   */
  async function confirmSetPassword(email: string, code: string, password: string): Promise<boolean> {
    authError.value = null
    const invalid = _validatePassword(password)
    if (invalid) {
      authError.value = invalid
      return false
    }
    if (!code.trim()) {
      authError.value = t('modal.auth.inputEmailCode')
      return false
    }
    const { error } = await getAuthDriver().confirmPasswordReset(email, code.trim(), password)
    if (error) {
      authError.value = error.message
      return false
    }
    _auditEvent('password_reset')
    return true
  }

  /** 发送找回密码邮件 */
  async function sendPasswordReset(email: string): Promise<boolean> {
    authError.value = null
    _ensureTicker()
    const remain = sendCooldownRemaining(email)
    if (remain > 0) {
      authError.value = t('modal.auth.retrySecondsLater', { n: remain })
      return false
    }
    const { error } = await getAuthDriver().sendPasswordReset(email)
    if (error) {
      if (_isRateLimitError(error)) {
        const rec = _rec(email)
        rec.sendUntil = Date.now() + SEND_COOLDOWN_MS
        _ensureTicker()
      }
      authError.value = error.message
      return false
    }
    const rec = _rec(email)
    rec.sendUntil = Date.now() + SEND_COOLDOWN_MS
    _ensureTicker()
    return true
  }

  /** keepLocal：保留本机的 AI 对话（账号已在别处注销，云端没有备份，由用户决定要不要清空） */
  async function signOut(opts?: { keepLocal?: boolean }): Promise<boolean> {
    authError.value = null
    // 本机数据可能属于另一个账号（换仓失败、尚未换仓）：退出时不能连带清掉对方的资料与对话
    const ownsLocal = !user.value || isSyncAllowedFor(user.value.id)
    // 主动登出：期间 SDK 可能抛无会话事件，标记后不再触发「抢救」，
    // 否则会拿还没清干净的 refresh_token 把人登回来。
    _manualSignOut = true
    _clearProactiveTimer()
    // 登出以「本地」为权威：远端 signOut 失败（离线 / 令牌已失效 / 服务端抖动）时
    // 若直接返回，E2E/Vault 解密密钥、自定义昵称头像、权益缓存都会留在设备上，
    // 而用户认为自己已经退出 —— 安全上比「没退干净」更糟。所以先把本地清干净，
    // 再按远端结果决定返回值与提示。
    const { error } = await getAuthDriver().signOut()
    if (error) authError.value = error.message
    _setSessionHint(false)
    for (const { cur, key } of PROFILE) {
      cur.value = ''
      if (!ownsLocal) continue
      safeRemoveItem(key)
      safeRemoveItem(key + CLOUD)
    }
    _profileCheckedAt = 0

    // 缺陷7：登出清空本机 AI 会话与同步游标（仅本机清理，不删除云端备份），
    // 防换账号后把上一账号的隐私对话加载进 UI；书签 IDB 数据不动（本地数据权威是有意设计）。
    if (ownsLocal && !opts?.keepLocal) {
      try {
        const { clearAllSessions } = await import('../lib/ai/chatSessions.js')
        clearAllSessions({ localOnly: true })
      } catch { /* ignore */ }
    }

    // 清空内存限流记录与停止 ticker，避免换号或重登录残留
    limits.value.clear()
    _stopTicker()

    // 登出时重置/锁定 E2E 与 Vault 敏感解密密钥
    try { useE2EStore().lock() } catch { /* ignore */ }
    try { useVaultStore().lock() } catch { /* ignore */ }

    // 登出时清空会员权益与交易明细缓存，防换号/登出信息泄露
    try {
      const { useEntitlement } = await import('../composables/domain/useEntitlement.js')
      useEntitlement().clear()
    } catch { /* ignore */ }
    try {
      const { clearTransactions } = await import('../composables/domain/useTransactions.js')
      clearTransactions()
    } catch { /* ignore */ }

    try {
      if (typeof sessionStorage !== 'undefined') {
        sessionStorage.removeItem('lv_e2e_canary_conflict_checked')
      }
    } catch { /* ignore */ }

    try {
      const { useUIStore } = await import('./ui.js')
      const ui = useUIStore()
      if (ui.curSpace === 'vault') {
        const { useDataStore } = await import('./data.js')
        const ds = useDataStore()
        await ds.switchSpace('main')
      }
    } catch { /* ignore */ }

    user.value = null
    session.value = null
    _manualSignOut = false
    // 远端失败：本地已登出（返回值 false 让调用方提示「服务端未确认」）
    return !error
  }

  async function signInWithOAuth(provider: 'github' | 'google'): Promise<boolean> {
    authError.value = null
    // 扩展侧边栏里与链被 iframe 嵌入：GitHub / Google 授权页禁止被嵌入，整页跳转会让侧边栏白屏。
    // 改为在新标签页完成授权（回跳到 /app 即在那个标签页登录）；侧边栏与标签页共享存储，
    // 认证 SDK 会把登录态同步过来（e2e/cross-tab-auth.spec.ts 守护）。
    // 新标签页必须在第一个 await 之前、仍处于用户点击时打开，否则会被当作弹窗拦截。
    const popup = useExtPanelStore().active && typeof window !== 'undefined' ? window.open('about:blank', '_blank') : null
    const redirectOrigin = typeof window !== 'undefined' ? window.location.origin : ''
    const redirectTo = `${redirectOrigin}/app`
    const { error, url } = await getAuthDriver().signInWithOAuth(provider, redirectTo)
    if (error) {
      popup?.close()
      authError.value = error.message
      return false
    }
    if (url && typeof window !== 'undefined') {
      if (popup) {
        // 授权页不需要回头访问侧边栏
        try { popup.opener = null } catch { /* 跨源后不可写 */ }
        popup.location.href = url
      } else {
        window.location.href = url
      }
    }
    return true
  }

  return {
    user, session, loading, sdkUnavailable, isRestoring, authError, authModalOpen,
    isLoggedIn, userEmail,
    customNickname, customAvatar, displayName, avatar, updateProfile, refreshProfile,
    init, ensureFreshSession, sendOtp, signInWithOAuth, verifyOtp, signOut, resetVerifyState,
    signInWithPassword, confirmSetPassword, sendPasswordReset,
    sendCooldownRemaining, verifyLockRemaining, cooldownTick,
  }
})
