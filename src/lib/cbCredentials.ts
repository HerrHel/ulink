/**
 * cbCredentials — 登录凭证的有效期判断与登录错误码（纯函数 / 常量）
 *
 * 从 cbAuthGuard 拆出：首屏的登录状态要用它，而 cbAuthGuard 只随云开发 SDK 懒加载。
 */

/** SDK 分包下载失败（多为断网 / 弱网）时的错误码：不代表未登录，调用方不得据此清登录态 */
export const CB_SDK_LOAD_FAILED = 'sdk_load_failed'

/** 刷新失败只是连不上 / 服务端暂时不可用（错误码取自 SDK）：凭证可能还有效，不能当成登录已失效 */
export function isTransientAuthError(err: { code?: unknown } | null | undefined): boolean {
  return /^(unreachable|server_error|unavailable|temporarily_unavailable|internal|deadline_exceeded|aborted|sdk_load_failed)$/.test(String(err?.code ?? ''))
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
