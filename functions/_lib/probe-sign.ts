/**
 * probe-sign.ts — 海外探针请求签名（真源；CF Pages 探针与 check-link 云函数共用）
 *
 * 背景（docs/CSP_ANTIABUSE_DESIGN.md §3.3、P-3）：探针原先只校验 Origin（可伪造）+ 单 isolate 软限流，
 * 等于一个公开的免费出海探测器。现在只接受 check-link 服务端带签名的请求：
 *
 *   GET <probe>/api/check-link?url=<enc>&ts=<毫秒>&sig=<hex>
 *   sig = HMAC-SHA256(PROBE_SHARED_SECRET, `${ts}\n${url}`)
 *
 * 校验：|now - ts| ≤ 60s、sig 常量时间比较。密钥只存在 check-link 环境变量与 CF Pages secret，不进前端。
 * 只用 Web Crypto（crypto.subtle）：CF Workers / Pages 与 Node 20 都原生支持，同一份代码两边可用。
 */

/** 签名有效期（毫秒）：覆盖时钟偏差与网络往返 */
export const PROBE_SIG_MAX_SKEW_MS = 60_000
/** 少于 32 字符的密钥视为未配置（fail-closed） */
export const PROBE_SECRET_MIN_LEN = 32

const enc = new TextEncoder()

function toHex(buf: ArrayBuffer): string {
  const b = new Uint8Array(buf)
  let s = ''
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0')
  return s
}

async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  return toHex(await crypto.subtle.sign('HMAC', key, enc.encode(payload)))
}

/** 常量时间比较两个等长十六进制串 */
function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

export function isProbeSecretUsable(secret: string | undefined | null): secret is string {
  return typeof secret === 'string' && secret.trim().length >= PROBE_SECRET_MIN_LEN
}

export async function signProbe(secret: string, ts: number, url: string): Promise<string> {
  return hmacHex(secret, `${ts}\n${url}`)
}

/** 生成带签名的探针地址 */
export async function buildSignedProbeUrl(endpoint: string, secret: string, url: string, now = Date.now()): Promise<string> {
  const sig = await signProbe(secret, now, url)
  const q = new URLSearchParams({ url, ts: String(now), sig })
  return `${endpoint}?${q.toString()}`
}

export type ProbeSigFailure = 'not_configured' | 'missing' | 'expired' | 'bad_signature'

/** 校验签名；成功返回 null，失败返回原因 */
export async function verifyProbeSignature(
  secret: string | undefined | null,
  url: string,
  tsRaw: string | null,
  sig: string | null,
  now = Date.now(),
): Promise<ProbeSigFailure | null> {
  if (!isProbeSecretUsable(secret)) return 'not_configured'
  if (!tsRaw || !sig || !/^[0-9]{10,16}$/.test(tsRaw) || !/^[a-f0-9]{64}$/.test(sig)) return 'missing'
  const ts = Number(tsRaw)
  if (!Number.isFinite(ts) || Math.abs(now - ts) > PROBE_SIG_MAX_SKEW_MS) return 'expired'
  const expected = await signProbe(secret, ts, url)
  return safeEqualHex(expected, sig) ? null : 'bad_signature'
}

/** 中转读取的签名内容：加前缀，与死链探测的签名互不通用 */
export function readSignPayload(url: string): string {
  return `read:${url}`
}

/** 生成带签名的中转读取地址 */
export async function buildSignedReadUrl(endpoint: string, secret: string, url: string, now = Date.now()): Promise<string> {
  const sig = await signProbe(secret, now, readSignPayload(url))
  const q = new URLSearchParams({ url, ts: String(now), sig })
  return `${endpoint}?${q.toString()}`
}
