/**
 * tier-gate.ts — 「无可信 IP」下的身份分层 + 分池全局限流（真源）
 *
 * 设计见 docs/CSP_ANTIABUSE_DESIGN.md §4（P0：先修 P-2）。这是将来 abuse-guard 的雏形，
 * 由 scripts/build-fn-assets.mjs 派生到各云函数目录（tier-gate.js），**不要手改派生件**。
 *
 * 要解决的问题（P-2）：原先 check-link / ai-api 的全局固定桶在鉴权**之前**扣减，
 * 所有请求共用一个桶。匿名脚本（伪造任意 XFF 都无所谓）刷满它，登录用户、付费用户
 * 一起 429——全局桶本是兜底，却成了把全站打瘫的杠杆。
 *
 * 新顺序：
 *   1. 先做**廉价**的离线验签（JWKS 本地验，不走 userinfo 兜底）——合法登录用户在这一步
 *      就拿到 uid，之后只进「登录池」，匿名流量再大也挤不到它。
 *   2. 带了 Bearer 但离线验不过（伪造 / opaque 令牌 / 公钥拉取失败）：先扣一个独立的
 *      「未验证池」，再走完整校验（含 userinfo 在线兜底）。这样伪造令牌既拿不到登录池，
 *      也不能把 userinfo 端点变成无限外呼。
 *   3. 全局桶按 tier 分池：`<fn>:global:authed` / `<fn>:global:anon`。
 *
 * 依赖全部注入（verify / consume），本模块零 I/O，便于单测。
 */

export type Tier = 'authed' | 'anon'

/** verifyCbToken 的最小形状（见 cb-auth.ts） */
export type VerifyFn = (
  authHeader: string | null | undefined,
  opts: { allowUserinfoFallback?: boolean },
) => Promise<{ ok: true; uid: string } | { ok: false; reason: string }>

/**
 * consume_rate_limit 的包装：返回 true = 放行，false = 超限。
 * RPC 出错必须抛出（调用方 fail-closed 成 503），**不要**在包装里吞掉错误返回 true。
 */
export type ConsumeFn = (key: string, limit: number, windowSecs: number) => Promise<boolean>

export type Identity =
  | { kind: 'authed'; uid: string }
  | { kind: 'anon' }
  /** 带了 Bearer 但完整校验仍失败：由调用方决定 401 还是按匿名处理 */
  | { kind: 'invalid'; reason: string }

export type GateFailure = { ok: false; status: 429 | 503; error: 'rate_limited' | 'quota_unavailable' }

/** 未验证池默认上限（次/分钟）：只承载「离线验签失败」的请求，正常用户几乎不会进来 */
export const DEFAULT_UNVERIFIED_PER_MIN = 300

function hasBearer(authHeader: string | null | undefined): boolean {
  return typeof authHeader === 'string' && /^Bearer\s+\S+/i.test(authHeader)
}

/**
 * 解析请求身份。廉价路径优先；只有离线验不过的 Bearer 才扣未验证池并走在线兜底。
 * 返回 GateFailure 表示未验证池超限（429）或计数/校验异常（503，fail-closed）。
 */
export async function resolveIdentity(
  authHeader: string | null | undefined,
  deps: {
    fn: string
    verify: VerifyFn | null
    consume: ConsumeFn
    unverifiedPerMin?: number
  },
): Promise<{ ok: true; identity: Identity } | GateFailure> {
  if (!hasBearer(authHeader) || !deps.verify) return { ok: true, identity: { kind: 'anon' } }

  try {
    const fast = await deps.verify(authHeader, { allowUserinfoFallback: false })
    if (fast.ok) return { ok: true, identity: { kind: 'authed', uid: fast.uid } }

    const limit = deps.unverifiedPerMin ?? DEFAULT_UNVERIFIED_PER_MIN
    if (limit > 0) {
      const allowed = await deps.consume(`${deps.fn}:global:unverified`, limit, 60)
      if (!allowed) return { ok: false, status: 429, error: 'rate_limited' }
    }

    const full = await deps.verify(authHeader, {})
    if (full.ok) return { ok: true, identity: { kind: 'authed', uid: full.uid } }
    return { ok: true, identity: { kind: 'invalid', reason: full.reason } }
  } catch {
    return { ok: false, status: 503, error: 'quota_unavailable' }
  }
}

/** 身份对应的分池层级（invalid 由调用方先处理；若按匿名放行则归入 anon 池） */
export function tierOf(identity: Identity): Tier {
  return identity.kind === 'authed' ? 'authed' : 'anon'
}

/** 分池全局桶的键：`<fn>:global:<tier>`（scope 可再细分，如 ai-api 的 action） */
export function globalKey(fn: string, tier: Tier, scope?: string): string {
  return scope ? `${fn}:global:${scope}:${tier}` : `${fn}:global:${tier}`
}

/**
 * 扣分池全局桶 + 个人分钟桶（按顺序，任一超限即停）。limit <= 0 的桶视为关闭。
 * 个人桶键由调用方给出（登录用 uid；匿名在 P0 仍是弱 IP 哈希或共享键）。
 */
export async function consumeBuckets(
  consume: ConsumeFn,
  buckets: ReadonlyArray<{ key: string; limit: number; windowSecs?: number }>,
): Promise<{ ok: true } | GateFailure> {
  try {
    for (const b of buckets) {
      if (!(b.limit > 0)) continue
      const allowed = await consume(b.key, b.limit, b.windowSecs ?? 60)
      if (!allowed) return { ok: false, status: 429, error: 'rate_limited' }
    }
    return { ok: true }
  } catch {
    return { ok: false, status: 503, error: 'quota_unavailable' }
  }
}

/**
 * 把 CloudBase rdb 的 rpc 包成 ConsumeFn：只认显式 true（拒绝时 data 是 {} 而非 false），
 * RPC 报错抛出交给调用方 fail-closed。
 */
export function rpcConsume(db: {
  rpc: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>
}): ConsumeFn {
  return async (key, limit, windowSecs) => {
    const r = await db.rpc('consume_rate_limit', { p_key: key, p_limit: limit, p_window_secs: windowSecs })
    if (r.error) throw new Error('consume_rate_limit failed')
    return r.data === true
  }
}
