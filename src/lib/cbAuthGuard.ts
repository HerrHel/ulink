/**
 * cbAuthGuard — CloudBase Auth SDK 会话续期与跨标签保护层
 *
 * 解决 @cloudbase/js-sdk (3.10.x) 在长期保持登录时的三个真实缺陷：
 * 1. `OAuth2Client._acquireLock` 只是单标签内存锁，多标签页 / 扩展侧边栏同时在
 *    access_token 过期后触发刷新会拿同一个一次性 refresh_token 并发请求；慢的
 *    那边拿到 `invalid_grant` 后会直接 `setCredentials(null)` 把刚刷新好的
 *    `localStorage` 凭证整个清空并通过 BroadcastChannel 踢掉所有标签。
 *    → 用 `navigator.locks` 串行化跨标签刷新（无 Web Locks 时退化为单标签互斥队列），
 *      拿到锁后先重读存储，已被其他标签轮换过则直接复用最新凭证。
 * 2. `setCredentials(null)` 在非显式登出期间，若存储里已经出现与当前失败刷新
 *    不同的新 refresh_token，禁止误清存储；网络错误本就不清凭证。
 * 3. `OAuth2Client.request`（如 `getUser`/`updateUser`）与 `app.request.fetch`
 *    （`app.rdb()`，传了 `shouldThrowOnError: false`）在时钟偏差或 access_token
 *    提前失效返回 401/unauthenticated 时直接失败或清空凭证。
 *    → 先静默刷新一次再重试原请求；仅当刷新凭据本身被明确拒绝才按登出处理。
 */
import { withLock } from './withLock.js'

const GUARDED = Symbol.for('ulink.cbAuthGuardInstalled')
const REFRESH_LOCK_NAME = 'ulink-cb-auth-refresh'

export interface CbCredentialsLike {
  access_token?: string
  refresh_token?: string
  expires_in?: number
  expires_at?: Date | string | number
  scope?: string
  [key: string]: unknown
}

export interface CbLocalCredentialsLike {
  getStorageCredentials?: () => Promise<{
    credentials?: CbCredentialsLike | null
    isAccessKeyCredentials?: boolean
  }>
  setCredentials?: (creds: CbCredentialsLike | null | undefined, opts?: unknown) => Promise<void>
  syncMemoryCredentials?: (creds: CbCredentialsLike | null) => void
}

export interface CbOAuth2ClientLike {
  localCredentials?: CbLocalCredentialsLike
  _refreshToken?: (creds: CbCredentialsLike | null, opts?: { throwError?: boolean }) => Promise<CbCredentialsLike>
  refreshToken?: (creds: CbCredentialsLike | null, opts?: { throwError?: boolean }) => Promise<CbCredentialsLike>
  request?: (url: string, opts?: Record<string, unknown>) => Promise<unknown>
  [GUARDED]?: boolean
}

export interface CbAppLike {
  auth?: {
    signOut?: (...args: unknown[]) => Promise<unknown>
  }
  oauthInstance?: {
    oauth2client?: CbOAuth2ClientLike
  }
  request?: {
    fetch?: (opts: Record<string, unknown>) => Promise<{ statusCode?: number } | unknown>
  }
}

/**
 * 解析会话中的 expires_at 为毫秒时间戳；支持 Date、ISO 字符串、秒级或毫秒级数字。
 */
export function parseExpiresAtMs(expiresAt: unknown): number | null {
  if (expiresAt instanceof Date) {
    const ms = expiresAt.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > 0) {
    // 小于 1e12 视为 Unix 秒级时间戳（1e12 秒约在公元 33658 年）
    return expiresAt < 1e12 ? expiresAt * 1000 : expiresAt
  }
  if (typeof expiresAt === 'string' && expiresAt.trim()) {
    const trimmed = expiresAt.trim()
    if (/^\d+(\.\d+)?$/.test(trimmed)) {
      const num = Number(trimmed)
      return Number.isFinite(num) && num > 0 ? (num < 1e12 ? num * 1000 : num) : null
    }
    const parsed = Date.parse(trimmed)
    return Number.isFinite(parsed) ? parsed : null
  }
  return null
}

/** 判断凭证的 access_token 是否仍在有效窗口内（至少保留 minBufferMs 余量） */
export function isCredentialsFresh(creds: { access_token?: unknown; accessToken?: unknown; expires_at?: unknown } | null | undefined, minBufferMs = 15_000): boolean {
  if (!creds) return false
  const tok = creds.access_token ?? creds.accessToken
  if (typeof tok !== 'string' || !tok) return false
  const expMs = parseExpiresAtMs(creds.expires_at)
  if (expMs === null) return false
  return expMs > Date.now() + minBufferMs
}

/**
 * 给 CloudBase app 实例安装幂等的会话刷新保护（可重复调用，非真实 SDK 表面自动静默跳过）。
 */
export function installCbAuthGuard(app: unknown): void {
  const cbApp = app as CbAppLike | null | undefined
  if (!cbApp) return

  // 访问一次 auth 触发惰性挂载 oauthInstance（registerAuth 后挂在 app 上）
  let authObj: CbAppLike['auth']
  try {
    authObj = cbApp.auth
  } catch {
    return
  }

  const oauth2client = cbApp.oauthInstance?.oauth2client
  const localCreds = oauth2client?.localCredentials
  if (
    !oauth2client ||
    oauth2client[GUARDED] ||
    typeof oauth2client._refreshToken !== 'function' ||
    !localCreds ||
    typeof localCreds.getStorageCredentials !== 'function' ||
    typeof localCreds.setCredentials !== 'function'
  ) {
    return
  }
  oauth2client[GUARDED] = true

  const origGetStorageCredentials = localCreds.getStorageCredentials.bind(localCreds)
  const origSetCredentials = localCreds.setCredentials.bind(localCreds)
  const origSyncMemory = typeof localCreds.syncMemoryCredentials === 'function'
    ? localCreds.syncMemoryCredentials.bind(localCreds)
    : () => {}
  const origRefreshToken = oauth2client._refreshToken.bind(oauth2client)
  const origOAuthRefreshToken = typeof oauth2client.refreshToken === 'function'
    ? oauth2client.refreshToken.bind(oauth2client)
    : (creds: CbCredentialsLike | null, opts?: { throwError?: boolean }) => oauth2client._refreshToken!(creds, opts)

  let _suppressNullClear = 0
  let _inExplicitSignOut = false
  let _activeRefreshOldToken: string | null = null
  let _inTabChain: Promise<unknown> = Promise.resolve()

  const runExclusive = <T>(fn: () => Promise<T>): Promise<T> => {
    const task = _inTabChain.then(
      () => withLock(REFRESH_LOCK_NAME, fn),
      () => withLock(REFRESH_LOCK_NAME, fn),
    )
    _inTabChain = task.catch(() => {})
    return task
  }

  const readStoredUserCreds = async (): Promise<CbCredentialsLike | null> => {
    try {
      const res = await origGetStorageCredentials()
      if (!res || res.isAccessKeyCredentials) return null
      return res.credentials ?? null
    } catch {
      return null
    }
  }

  // 1) 保护 setCredentials：抑制重试首轮误清，且绝不用过期刷新把其他标签已写好的新令牌抹掉
  localCreds.setCredentials = async (val, opts) => {
    const isClear = !val || !val.expires_in
    if (isClear && !_inExplicitSignOut) {
      if (_suppressNullClear > 0) return
      if (_activeRefreshOldToken) {
        const stored = await readStoredUserCreds()
        if (stored?.refresh_token && stored.refresh_token !== _activeRefreshOldToken) {
          origSyncMemory(stored)
          return
        }
      }
    }
    return origSetCredentials(val, opts)
  }

  // 2) 跨标签独占刷新 + 进锁后重读存储：避免多标签同时拿着同一个一次性 refresh_token 互踢
  oauth2client._refreshToken = (creds, opts) =>
    runExclusive(async () => {
      const stored = await readStoredUserCreds()
      const effective = stored ?? creds
      const rotatedElsewhere = Boolean(
        creds?.refresh_token &&
        stored?.refresh_token &&
        stored.refresh_token !== creds.refresh_token &&
        stored.access_token,
      )
      const refreshedWhileWaiting = Boolean(
        (!creds || !isCredentialsFresh(creds, 10_000)) &&
        isCredentialsFresh(stored, 15_000),
      )
      if ((rotatedElsewhere || refreshedWhileWaiting) && stored) {
        origSyncMemory(stored)
        return stored
      }

      const prevRefresh = effective?.refresh_token ?? null
      _activeRefreshOldToken = prevRefresh
      try {
        const res = await origRefreshToken(effective, opts)
        if (!res?.access_token && prevRefresh) {
          const after = await readStoredUserCreds()
          if (after?.refresh_token && after.refresh_token !== prevRefresh && after.access_token) {
            origSyncMemory(after)
            return after
          }
        }
        return res
      } catch (err) {
        // 兜底：若旧版缓存标签/外部过程在请求在途期间完成了轮换，直接复用最新存储凭证
        if (prevRefresh) {
          const after = await readStoredUserCreds()
          if (after?.refresh_token && after.refresh_token !== prevRefresh && after.access_token) {
            origSyncMemory(after)
            return after
          }
        }
        throw err
      } finally {
        _activeRefreshOldToken = null
      }
    })

  // 3) 保护 OAuth2Client.request（如 getUser/updateUser）：遇到 unauthenticated 先刷新重试一次，不直接清掉凭证
  if (typeof oauth2client.request === 'function') {
    const origRequest = oauth2client.request.bind(oauth2client)
    oauth2client.request = async (url, reqOpts) => {
      const canRetryAuth =
        Boolean(reqOpts?.withCredentials) &&
        !reqOpts?._ulinkRetriedAuth &&
        typeof url === 'string' &&
        !url.includes('/token') &&
        !url.includes('/signout') &&
        !url.includes('/revoke')

      if (!canRetryAuth) return origRequest(url, reqOpts)

      const storedBefore = await readStoredUserCreds()
      if (!storedBefore?.refresh_token) return origRequest(url, reqOpts)

      const cloneHeaders = (h: unknown): Record<string, unknown> | undefined => {
        if (!h || typeof h !== 'object') return undefined
        const next = { ...(h as Record<string, unknown>) }
        delete next.Authorization
        delete next.authorization
        return next
      }

      const firstOpts: Record<string, unknown> = {
        ...(reqOpts || {}),
        ...(reqOpts?.headers ? { headers: { ...(reqOpts.headers as Record<string, unknown>) } } : {}),
      }

      _suppressNullClear++
      let firstErr: unknown
      try {
        return await origRequest(url, firstOpts)
      } catch (err) {
        firstErr = err
      } finally {
        _suppressNullClear--
      }

      const errCode = (firstErr as { error?: unknown } | null)?.error
      if (errCode !== 'unauthenticated') throw firstErr

      const storedAfter = await readStoredUserCreds()
      if (
        storedAfter?.access_token &&
        storedBefore.access_token &&
        storedAfter.access_token !== storedBefore.access_token
      ) {
        origSyncMemory(storedAfter)
      } else {
        try {
          const refreshed = await origOAuthRefreshToken(storedBefore)
          if (!refreshed?.access_token) throw firstErr
        } catch {
          throw firstErr
        }
      }

      const retryHeaders = cloneHeaders(reqOpts?.headers)
      return origRequest(url, {
        ...(reqOpts || {}),
        ...(retryHeaders ? { headers: retryHeaders } : {}),
        _ulinkRetriedAuth: true,
      })
    }
  }

  // 4) 保护 app.request.fetch（app.rdb() 走这里，shouldThrowOnError=false 时 401 不抛异常）
  if (cbApp.request && typeof cbApp.request.fetch === 'function') {
    const origAppFetch = cbApp.request.fetch.bind(cbApp.request)
    cbApp.request.fetch = async (fetchOpts) => {
      const canRetryAuth =
        fetchOpts?.withCredentials !== false &&
        fetchOpts?.token == null &&
        !fetchOpts?._ulinkRetriedAuth

      const beforeAccessToken = canRetryAuth
        ? (await readStoredUserCreds())?.access_token
        : undefined

      const res = await origAppFetch(fetchOpts)
      const status = (res as { statusCode?: unknown } | null)?.statusCode
      if (status === 401 && canRetryAuth) {
        const storedAfter = await readStoredUserCreds()
        if (
          storedAfter?.access_token &&
          beforeAccessToken &&
          storedAfter.access_token !== beforeAccessToken
        ) {
          origSyncMemory(storedAfter)
          return await origAppFetch({ ...(fetchOpts || {}), _ulinkRetriedAuth: true })
        }
        if (storedAfter?.refresh_token) {
          try {
            const refreshed = await origOAuthRefreshToken(storedAfter)
            if (!refreshed?.access_token) return res
            return await origAppFetch({ ...(fetchOpts || {}), _ulinkRetriedAuth: true })
          } catch {
            return res
          }
        }
      }
      return res
    }
  }

  // 5) 显式登出始终放行清理本地凭证
  if (authObj && typeof authObj.signOut === 'function') {
    const origSignOut = authObj.signOut.bind(authObj)
    authObj.signOut = async (...args: unknown[]) => {
      _inExplicitSignOut = true
      try {
        return await origSignOut(...args)
      } finally {
        _inExplicitSignOut = false
      }
    }
  }
}
