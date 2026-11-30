/**
 * http-kit — CloudBase HTTP 云函数共用的请求/响应中间件（真源）
 *
 * 由 scripts/build-fn-assets.mjs 用 esbuild 派生到各函数目录的 http-kit.js（CJS），
 * 云函数目录是独立部署单元，运行时不跨目录 require。**改这里，跑 `node scripts/build-fn-assets.mjs`**；
 * CI 的派生资产漂移守卫（build + git diff --exit-code）会拦住只改派生文件或忘了重新生成的情况。
 *
 * 收口前 account / redeem / share-admin / pay 各手抄一份 isOriginAllowed / corsHeaders /
 * sendJson / readJsonBody / consume_rate_limit 判定，口径一致但改一处要改四处。
 * 本模块保留原语义：
 *   - CORS：无 Origin（同源/服务端）放行；配置了白名单才放行白名单；**未配置即拒绝跨域（fail-closed）**；
 *   - 限流：consume_rate_limit 拒绝时 data 是 {} 而非 false，**只认显式 true**；RPC 出错一律 fail-closed
 *     （收口后 rpc 抛异常也归为 'error' → 503，此前会落到外层 catch 回 500，同为拒绝）；
 *   - JSON body：顶层非对象（数组 / null / 数字）按 invalid_json 拒绝（此前 null 会在读 body.action 时抛 500）。
 */
import type { IncomingMessage, ServerResponse } from 'node:http'

export type HeaderMap = Record<string, string>

/** 解析逗号分隔的 ALLOWED_ORIGINS；为空时用 fallback（传 [] 即「未配置 = 拒绝跨域」） */
export function parseAllowedOrigins(raw: string | undefined, fallback: readonly string[] = []): string[] {
  const list = (raw || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return list.length ? list : [...fallback]
}

export interface CorsOptions {
  allowedOrigins: readonly string[]
  /** Access-Control-Allow-Methods，默认 'POST, OPTIONS' */
  methods?: string
  /** Access-Control-Allow-Headers，默认与前端 supabase-js 兼容的四个头 */
  allowHeaders?: string
  /** Access-Control-Max-Age（秒），缺省不下发 */
  maxAgeSec?: number
}

export interface CorsPolicy {
  isOriginAllowed(origin: string | undefined): boolean
  headersFor(origin: string | undefined): HeaderMap
}

export function createCorsPolicy(opts: CorsOptions): CorsPolicy {
  const allowed = [...opts.allowedOrigins]
  const methods = opts.methods || 'POST, OPTIONS'
  const allowHeaders = opts.allowHeaders || 'authorization, content-type, apikey, x-client-info'

  function isOriginAllowed(origin: string | undefined): boolean {
    if (!origin) return true // 无 Origin 的服务端/同源调用放行
    if (allowed.length === 0) return false // 未配置白名单即拒绝跨域（fail-closed）
    return allowed.includes(origin)
  }

  function headersFor(origin: string | undefined): HeaderMap {
    const h: HeaderMap = {
      'Access-Control-Allow-Headers': allowHeaders,
      'Access-Control-Allow-Methods': methods,
      Vary: 'Origin',
    }
    if (opts.maxAgeSec !== undefined) h['Access-Control-Max-Age'] = String(opts.maxAgeSec)
    if (origin && isOriginAllowed(origin)) h['Access-Control-Allow-Origin'] = origin
    return h
  }

  return { isOriginAllowed, headersFor }
}

/** JSON 响应：统一 no-store + 精确 Content-Length */
export function sendJson(res: ServerResponse, status: number, obj: unknown, extra: HeaderMap = {}): void {
  const body = JSON.stringify(obj)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extra,
  })
  res.end(body)
}

/** 读请求体失败原因：超限 / 非法 JSON（调用方据此回 413/400） */
export type BodyErrorCode = 'too_large' | 'invalid_json'

/** 收集原始 body（验签类回调必须用原文，不能先 parse 再 stringify） */
export function readRawBody(req: IncomingMessage, limit: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) {
        reject(new Error('too_large'))
        req.destroy()
        return
      }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** 读 JSON body；空 body 视为 {}。失败抛 Error(message = BodyErrorCode) */
export async function readJsonBody(req: IncomingMessage, limit: number): Promise<Record<string, unknown>> {
  const raw = await readRawBody(req, limit)
  try {
    const parsed: unknown = JSON.parse(raw || '{}')
    // 顶层必须是对象：数组 / 数字等直接按非法处理，避免下游 body.action 之类的读取越界
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not_object')
    return parsed as Record<string, unknown>
  } catch {
    throw new Error('invalid_json')
  }
}

/** 把 readJsonBody 的异常映射成标准错误码（HTTP 状态由各函数沿用自己的历史口径） */
export function bodyErrorCode(e: unknown): 'body_too_large' | 'invalid_json' {
  return e instanceof Error && e.message === 'too_large' ? 'body_too_large' : 'invalid_json'
}

/** 最小 rpc 端口（@cloudbase/node-sdk rdb() 的子集） */
export interface RpcPort {
  rpc(fn: string, args?: Record<string, unknown>): PromiseLike<{ data: unknown; error: unknown }>
}

export type RateLimitVerdict = 'ok' | 'limited' | 'error'

/**
 * consume_rate_limit 统一判定（fail-closed）：
 *   - RPC 出错 / 抛异常 → 'error'（调用方回 503，宁可不可用也不放行）
 *   - data === true → 'ok'；其余（含 {}、false、null）→ 'limited'
 */
export async function consumeRateLimit(
  db: RpcPort,
  key: string,
  limit: number,
  windowSecs: number,
  onError?: (err: unknown) => void,
): Promise<RateLimitVerdict> {
  try {
    const r = await db.rpc('consume_rate_limit', { p_key: key, p_limit: limit, p_window_secs: windowSecs })
    if (r.error) {
      onError?.(r.error)
      return 'error'
    }
    return r.data === true ? 'ok' : 'limited'
  } catch (e) {
    onError?.(e)
    return 'error'
  }
}
