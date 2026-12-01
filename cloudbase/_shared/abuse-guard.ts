/**
 * abuse-guard.ts — 匿名 PoW 通行证（真源，P1）
 *
 * 设计见 docs/CSP_ANTIABUSE_DESIGN.md §4.3。由 scripts/build-fn-assets.mjs 派生到各函数目录，
 * **不要手改派生件**。身份分层与分池全局桶在 ./tier-gate.ts，本模块只管「匿名身份怎么来」。
 *
 * 背景：CloudBase 网关不回填可信客户端 IP，按 IP 计数的匿名额度换个请求头就是一个新桶。
 * 通行证把「新身份」的成本从「改一个头」变成「解一道 PoW」：
 *
 *   1) pass_challenge(scope)  → 带 scope 绑定的 PoW 挑战（难度随签发速率动态升高）
 *   2) 浏览器在 Worker 里解题
 *   3) pass_redeem(scope, 解答) → 校验 + jti 一次性消费 → 签发通行证
 *        通行证 = v1.<base64url(payload)>.<hmac>，payload = { sid, scope, iat, exp, q }
 *   4) 之后请求带 X-Ulink-Pass；函数侧 verifyPass → consumePass(`pass:<scope>:<sid>`, q)
 *
 * 安全要点：
 * - 挑战与通行证用**不同的派生密钥**签名，且都按 scope 派生：为便宜 scope 解的题
 *   换不到昂贵 scope 的通行证，挑战签名也不能冒充通行证签名。
 * - 通行证本身无状态；额度 q 记在 DB（consume_rate_limit），所以复制通行证不会多出额度。
 * - 密钥轮换：ABUSE_PASS_SECRET 为现用，ABUSE_PASS_SECRET_PREV 只用于验签（过渡 30 分钟）。
 * - 任何计数 RPC 出错 → 抛出交给调用方 fail-closed（503）。
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { issuePowChallenge, verifyPowSolution, type PowChallenge } from './pow'
import type { ConsumeFn } from './tier-gate'

/** 请求头（小写，Node 的 req.headers 键） */
export const PASS_HEADER = 'x-ulink-pass'

export interface PassPolicy {
  /** 每张通行证可用的次数 */
  q: number
  /** 通行证有效期（秒） */
  ttlSec: number
}

/**
 * 各 scope 的通行证额度。新函数接入匿名通行证 = 在这里加一项。
 * 数值口径：与原「按 IP」的匿名额度同量级，但每拿一份要解一道题。
 */
export const ABUSE_POLICY: Readonly<Record<string, PassPolicy>> = Object.freeze({
  'check-link': { q: 20, ttlSec: 30 * 60 },
  'extract-video': { q: 5, ttlSec: 30 * 60 },
  // 分享密码门：免费尝试用完后每次提交都要带通行证；一张只能试 3 次，爆破成本随解题线性上升
  'share-pass': { q: 3, ttlSec: 10 * 60 },
})

export function isPassScope(scope: unknown): scope is string {
  return typeof scope === 'string' && Object.prototype.hasOwnProperty.call(ABUSE_POLICY, scope)
}

// ── 密钥 ──────────────────────────────────────────────────────────────

/** 少于 32 字符的密钥视为未配置（fail-closed：通行证功能整体不可用，而不是用弱密钥） */
const MIN_SECRET_LEN = 32

export interface PassSecrets {
  /** 签发用 */
  current: string
  /** 验签用（current 在前） */
  verify: string[]
}

export function readPassSecrets(env: Record<string, string | undefined>): PassSecrets | null {
  const current = (env.ABUSE_PASS_SECRET || '').trim()
  if (current.length < MIN_SECRET_LEN) return null
  const prev = (env.ABUSE_PASS_SECRET_PREV || '').trim()
  return { current, verify: prev.length >= MIN_SECRET_LEN ? [current, prev] : [current] }
}

function derive(secret: string, purpose: string): string {
  return createHmac('sha256', secret).update(purpose, 'utf8').digest('hex')
}
const powKey = (secret: string, scope: string) => derive(secret, `pow:${scope}`)
const passKey = (secret: string) => derive(secret, 'pass:v1')

// ── 动态难度 ──────────────────────────────────────────────────────────

/**
 * 难度阶梯：按「本 scope 每分钟签发挑战数」逐级升高。
 * 实现只用 consume_rate_limit：依次尝试各级的计数桶，第一个未满的桶决定难度。
 * 因此各级门槛是累计的：前 300 个 → 14，接下来 1200 个 → 17，再 3000 个 → 19，其后 → 21。
 */
export const DIFFICULTY_TIERS: ReadonlyArray<{ perMin: number; difficulty: number }> = [
  { perMin: 300, difficulty: 14 },
  { perMin: 1200, difficulty: 17 },
  { perMin: 3000, difficulty: 19 },
]
export const DIFFICULTY_CEILING = 21

export async function pickDifficulty(consume: ConsumeFn, scope: string): Promise<number> {
  for (let i = 0; i < DIFFICULTY_TIERS.length; i++) {
    const t = DIFFICULTY_TIERS[i]
    if (await consume(`pass-issue:${scope}:t${i}`, t.perMin, 60)) return t.difficulty
  }
  return DIFFICULTY_CEILING
}

// ── 挑战 ──────────────────────────────────────────────────────────────

/** 挑战有效期：解题最慢档（难度 21）在低端机上也应在 2 分钟内完成 */
const CHALLENGE_TTL_MS = 2 * 60 * 1000

export function issuePassChallenge(secrets: PassSecrets, scope: string, difficulty: number): PowChallenge {
  return issuePowChallenge(powKey(secrets.current, scope), { difficulty, ttlMs: CHALLENGE_TTL_MS })
}

// ── 通行证 ────────────────────────────────────────────────────────────

export interface PassClaims {
  sid: string
  scope: string
  /** 秒 */
  iat: number
  /** 秒 */
  exp: number
  q: number
}

function b64url(s: string): string {
  return Buffer.from(s, 'utf8').toString('base64url')
}

function signPass(secret: string, body: string): string {
  return createHmac('sha256', passKey(secret)).update(`v1.${body}`, 'utf8').digest('hex')
}

export function mintPass(secrets: PassSecrets, scope: string, nowMs = Date.now()): { pass: string; claims: PassClaims } {
  const policy = ABUSE_POLICY[scope]
  const iat = Math.floor(nowMs / 1000)
  const claims: PassClaims = {
    sid: randomBytes(16).toString('hex'),
    scope,
    iat,
    exp: iat + policy.ttlSec,
    q: policy.q,
  }
  const body = b64url(JSON.stringify(claims))
  return { pass: `v1.${body}.${signPass(secrets.current, body)}`, claims }
}

export type PassVerifyFailure = 'malformed' | 'bad_signature' | 'expired' | 'scope_mismatch'

export function verifyPass(
  secrets: PassSecrets,
  token: unknown,
  scope: string,
  nowMs = Date.now(),
): { ok: true; claims: PassClaims } | { ok: false; reason: PassVerifyFailure } {
  if (typeof token !== 'string' || token.length > 512) return { ok: false, reason: 'malformed' }
  const m = /^v1\.([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.exec(token)
  if (!m) return { ok: false, reason: 'malformed' }
  const [, body, sig] = m

  const given = Buffer.from(sig, 'hex')
  const signedOk = secrets.verify.some((s) => {
    const expected = Buffer.from(signPass(s, body), 'hex')
    return expected.length === given.length && timingSafeEqual(expected, given)
  })
  if (!signedOk) return { ok: false, reason: 'bad_signature' }

  let claims: PassClaims
  try {
    claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PassClaims
  } catch {
    return { ok: false, reason: 'malformed' }
  }
  if (
    !claims ||
    typeof claims.sid !== 'string' || !/^[a-f0-9]{32}$/.test(claims.sid) ||
    typeof claims.scope !== 'string' ||
    !Number.isInteger(claims.exp) || !Number.isInteger(claims.q) || claims.q <= 0
  ) {
    return { ok: false, reason: 'malformed' }
  }
  if (claims.scope !== scope) return { ok: false, reason: 'scope_mismatch' }
  if (Math.floor(nowMs / 1000) >= claims.exp) return { ok: false, reason: 'expired' }
  return { ok: true, claims }
}

/** 扣一次通行证额度；返回 false = 本通行证额度已用完。RPC 出错抛出（调用方 503） */
export async function consumePass(consume: ConsumeFn, claims: PassClaims, nowMs = Date.now()): Promise<boolean> {
  const remaining = Math.max(1, claims.exp - Math.floor(nowMs / 1000))
  return consume(`pass:${claims.scope}:${claims.sid}`, claims.q, remaining + 60)
}

// ── 兑换 ──────────────────────────────────────────────────────────────

export type RedeemResult =
  | { ok: true; pass: string; exp: number; q: number }
  | { ok: false; status: 400 | 409 | 503; error: 'invalid_scope' | 'pow_invalid' | 'pow_replayed' | 'quota_unavailable' }

/**
 * 校验 PoW 解答并签发通行证。jti 一次性消费防重放（同一份解答不能换两张通行证）。
 */
export async function redeemPass(
  secrets: PassSecrets,
  scope: unknown,
  solution: unknown,
  consume: ConsumeFn,
  nowMs = Date.now(),
): Promise<RedeemResult> {
  if (!isPassScope(scope)) return { ok: false, status: 400, error: 'invalid_scope' }
  const valid = secrets.verify.some((s) => verifyPowSolution(powKey(s, scope), solution))
  if (!valid) return { ok: false, status: 400, error: 'pow_invalid' }
  const jti = String((solution as { jti: string }).jti)
  try {
    // 窗口覆盖挑战的整个有效期即可：过期的解答本身已校验不过
    const fresh = await consume(`pow-jti:${scope}:${jti}`, 1, Math.ceil(CHALLENGE_TTL_MS / 1000) + 60)
    if (!fresh) return { ok: false, status: 409, error: 'pow_replayed' }
  } catch {
    return { ok: false, status: 503, error: 'quota_unavailable' }
  }
  const { pass, claims } = mintPass(secrets, scope, nowMs)
  return { ok: true, pass, exp: claims.exp, q: claims.q }
}

// ── 函数侧准入（匿名请求）────────────────────────────────────────────

/**
 * 匿名通行证开关（每个接入函数一个环境变量，如 CHECK_LINK_ANON_PASS）：
 * - off：忽略通行证，沿用旧的「按 IP」匿名额度；
 * - optional（默认）：带了通行证就按通行证计额，没带沿用旧路径——用于前端发版期间兼容旧缓存；
 * - required：没带通行证一律 428，伪造 IP 头不再有任何用处。
 */
export type AnonPassMode = 'off' | 'optional' | 'required'

export function readAnonPassMode(raw: string | undefined): AnonPassMode {
  const v = (raw || '').trim().toLowerCase()
  return v === 'off' || v === 'required' ? v : 'optional'
}

export type AnonPassDecision =
  /** 通行证有效且已扣一次额度 */
  | { kind: 'pass'; claims: PassClaims }
  /** 未使用通行证：调用方走旧的按 IP 匿名额度 */
  | { kind: 'legacy' }
  | {
      kind: 'reject'
      status: 428 | 429 | 503
      error: 'pass_required' | 'pass_invalid' | 'pass_exhausted' | 'pass_unavailable' | 'quota_unavailable'
    }

/**
 * 匿名请求的通行证准入。带了通行证但无效（过期 / 篡改 / scope 不符）一律 428 pass_invalid，
 * 即使在 optional 模式下也不静默降级——前端收到后会换一张新的重试。
 */
export async function admitAnonPass(
  header: unknown,
  opts: {
    scope: string
    mode: AnonPassMode
    secrets: PassSecrets | null
    consume: ConsumeFn
    nowMs?: number
  },
): Promise<AnonPassDecision> {
  if (opts.mode === 'off') return { kind: 'legacy' }
  const token = Array.isArray(header) ? header[0] : header
  const present = typeof token === 'string' && token.trim() !== ''

  if (!opts.secrets) {
    return opts.mode === 'required'
      ? { kind: 'reject', status: 503, error: 'pass_unavailable' }
      : { kind: 'legacy' }
  }
  if (!present) {
    return opts.mode === 'required'
      ? { kind: 'reject', status: 428, error: 'pass_required' }
      : { kind: 'legacy' }
  }

  const v = verifyPass(opts.secrets, (token as string).trim(), opts.scope, opts.nowMs)
  if (!v.ok) return { kind: 'reject', status: 428, error: 'pass_invalid' }
  try {
    const allowed = await consumePass(opts.consume, v.claims, opts.nowMs)
    if (!allowed) return { kind: 'reject', status: 429, error: 'pass_exhausted' }
  } catch {
    return { kind: 'reject', status: 503, error: 'quota_unavailable' }
  }
  return { kind: 'pass', claims: v.claims }
}
