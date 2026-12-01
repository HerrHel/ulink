/**
 * abuseGate.ts — 匿名 PoW 通行证的前端一侧（P1）
 *
 * 设计见 docs/CSP_ANTIABUSE_DESIGN.md §4.3 / §4.7；服务端真源 cloudbase/_shared/abuse-guard.ts。
 *
 * 流程：account 云函数签发挑战（pass_challenge）→ 本地在 Worker 里解题 → 换通行证（pass_redeem）
 * → 之后调用匿名可用的云函数时带 `X-Ulink-Pass` 头。通行证有额度 q 与有效期，用完或过期时
 * 服务端回 428 / pass_*，这里自动换一张再重试**一次**。
 *
 * 约定：
 * - 通行证只存内存，不落 localStorage（防跨账号串用，也无需登记 ACCOUNT_SCOPED_KEYS）；
 *   刷新页面后重新解一题即可（低负载时 ~0.1s）。
 * - 已登录请求不带通行证（服务端按 uid 计量），调用方传了 token 就不必走本模块。
 * - 同一 scope 的并发请求合并为一次解题。
 */
import { invokeCbFunction } from './cloudbase.js'
import { solvePow } from './pow.js'
import type { PowWorkerRequest, PowWorkerResponse } from './pow.worker.js'

/** 请求头名（服务端按小写 x-ulink-pass 读取） */
export const PASS_HEADER = 'X-Ulink-Pass'

/** 服务端用来表示「需要 / 换一张通行证」的错误码 */
const PASS_REJECTIONS: ReadonlySet<string> = new Set([
  'pow_required',
  'pass_required',
  'pass_invalid',
  'pass_exhausted',
])

/** 距过期不足这么多秒的通行证视为已失效，提前换新，避免请求途中过期 */
const EXPIRY_SKEW_SEC = 30

/** 解题超时：最高难度在低端机上的余量 */
const SOLVE_TIMEOUT_MS = 90_000

interface PowChallenge {
  challenge: string
  difficulty: number
  exp: number
  jti: string
  signature: string
}

interface CachedPass {
  pass: string
  /** 秒 */
  exp: number
}

const _passes = new Map<string, CachedPass>()
const _inflight = new Map<string, Promise<string | null>>()

/** 解题迭代上限：期望次数 2^d 的 16 倍，失败概率可忽略（e^-16） */
export function maxItersFor(difficulty: number): number {
  return Math.min(2 ** (Math.max(1, difficulty) + 4), 2 ** 27)
}

/** 在 Worker 里解题；Worker 不可用（测试环境 / 安全策略）时回落主线程 */
export async function solveOffThread(challenge: string, difficulty: number): Promise<string | null> {
  const maxIters = maxItersFor(difficulty)
  if (typeof Worker === 'undefined') return solvePow(challenge, difficulty, maxIters)

  let worker: Worker
  try {
    worker = new Worker(new URL('./pow.worker.js', import.meta.url), { type: 'module' })
  } catch {
    return solvePow(challenge, difficulty, maxIters)
  }
  const id = 'pow_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 7)
  return new Promise<string | null>((resolve) => {
    const done = (nonce: string | null) => {
      clearTimeout(timer)
      worker.terminate()
      resolve(nonce)
    }
    const timer = setTimeout(() => done(null), SOLVE_TIMEOUT_MS)
    worker.onmessage = (e: MessageEvent<PowWorkerResponse>) => {
      if (e.data?.id === id) done(e.data.nonce)
    }
    worker.onerror = () => {
      // Worker 脚本加载失败：回落主线程，别让用户卡在这里
      clearTimeout(timer)
      worker.terminate()
      solvePow(challenge, difficulty, maxIters).then(resolve, () => resolve(null))
    }
    worker.postMessage({ id, challenge, difficulty, maxIters } satisfies PowWorkerRequest)
  })
}

function nowSec(): number {
  return Math.floor(Date.now() / 1000)
}

/** 取缓存中仍有效的通行证（不发请求） */
export function peekPass(scope: string): string | null {
  const c = _passes.get(scope)
  if (!c) return null
  if (c.exp - EXPIRY_SKEW_SEC <= nowSec()) {
    _passes.delete(scope)
    return null
  }
  return c.pass
}

export function dropPass(scope: string): void {
  _passes.delete(scope)
}

/** 登录 / 登出 / 换号时调用：通行证属于「匿名身份」，不跨身份复用 */
export function clearAbusePasses(): void {
  _passes.clear()
}

async function _acquire(scope: string): Promise<string | null> {
  const ch = await invokeCbFunction('account', { action: 'pass_challenge', scope })
  const pow = (ch.data as { pow?: PowChallenge } | null)?.pow
  if (ch.error || !pow?.challenge) return null

  const nonce = await solveOffThread(pow.challenge, pow.difficulty)
  if (!nonce) return null

  const rd = await invokeCbFunction('account', {
    action: 'pass_redeem',
    scope,
    solution: { ...pow, nonce },
  })
  const d = rd.data as { pass?: string; exp?: number } | null
  if (rd.error || typeof d?.pass !== 'string' || typeof d.exp !== 'number') return null
  _passes.set(scope, { pass: d.pass, exp: d.exp })
  return d.pass
}

/** 取一张可用通行证：有缓存用缓存，否则解题换新；并发调用合并。失败返回 null */
export async function acquirePass(scope: string): Promise<string | null> {
  const cached = peekPass(scope)
  if (cached) return cached
  const running = _inflight.get(scope)
  if (running) return running
  const p = _acquire(scope).catch(() => null).finally(() => _inflight.delete(scope))
  _inflight.set(scope, p)
  return p
}

type GatedResult = { error: { message: string; code?: string } | null; data?: unknown }

/** 服务端是否要求（换）通行证：HTTP 428，或 body.error 属于 pass_* / pow_required */
export function isPassRejection(res: GatedResult): boolean {
  if (res.error?.code === '428') return true
  const err = (res.data as { error?: unknown } | null | undefined)?.error
  return !!res.error && typeof err === 'string' && PASS_REJECTIONS.has(err)
}

/**
 * 带通行证调用。`call` 接收要附加的请求头；若服务端要求通行证，换新后重试一次。
 * 拿不到通行证（服务端未配置 / 解题失败）时原样返回第一次的结果，由调用方按普通错误处理。
 */
export async function withAbusePass<T extends GatedResult>(
  scope: string,
  call: (headers: Record<string, string>) => Promise<T>,
): Promise<T> {
  const cached = peekPass(scope)
  const first = await call(cached ? { [PASS_HEADER]: cached } : {})
  if (!isPassRejection(first)) return first

  dropPass(scope)
  const pass = await acquirePass(scope)
  if (!pass) return first
  return call({ [PASS_HEADER]: pass })
}

/** 测试钩子：清空缓存与在途请求 */
export function __resetAbuseGateForTest(): void {
  _passes.clear()
  _inflight.clear()
}
