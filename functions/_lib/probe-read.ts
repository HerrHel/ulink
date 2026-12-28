/**
 * probe-read — 海外中转读取（视频链接解析用）
 *
 * 境内云函数连不上 r.jina.ai，由本端点在境外代取。只做这一件事：
 *   GET <探针>/api/read-page?url=<enc>&ts=<毫秒>&sig=<hex>
 * - 只认 extract-video 云函数带 HMAC 的请求（probe-sign.ts，与死链探测分开签名域）；
 * - 只会请求 r.jina.ai，传什么地址都不能让它直连第三方，不是通用代理；
 * - 返回 { ok, text } / { ok:false, status }。
 */
import { verifyProbeSignature, readSignPayload } from './probe-sign.js'
import { isPrivateHost } from '../../cloudbase/_shared/ssrf-guard.js'

const MAX_URL_LENGTH = 2048
const MAX_TEXT_CHARS = 100_000
const DEFAULT_TIMEOUT_MS = 28_000

export interface ReadOptions {
  /** 值为空 / 过短视为未配置，全部拒绝 */
  signatureSecret: string
  /** Jina API key：它对 Cloudflare 出口的匿名请求回 401，配了才读得到 */
  jinaApiKey?: string
  timeoutMs?: number
  fetchImpl?: typeof fetch
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  })
}

function parseTarget(raw: string): URL | null {
  if (!raw || raw.length > MAX_URL_LENGTH) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    if (url.username || url.password || isPrivateHost(url.hostname)) return null
    return url
  } catch {
    return null
  }
}

export async function handleRead(request: Request, opts: ReadOptions): Promise<Response> {
  if (request.method !== 'GET') return json({ error: 'method_not_allowed' }, 405)
  const q = new URL(request.url).searchParams
  const raw = q.get('url') || ''
  const failure = await verifyProbeSignature(opts.signatureSecret, readSignPayload(raw), q.get('ts'), q.get('sig'))
  if (failure) return json({ error: 'forbidden' }, 403)
  const target = parseTarget(raw)
  if (!target) return json({ error: 'invalid_url' }, 400)

  try {
    const res = await (opts.fetchImpl ?? fetch)('https://r.jina.ai/' + target.href, {
      headers: {
        Accept: 'text/markdown, text/plain, */*',
        'X-No-Cache': 'true',
        ...(opts.jinaApiKey ? { Authorization: `Bearer ${opts.jinaApiKey}` } : {}),
      },
      signal: AbortSignal.timeout(opts.timeoutMs ?? DEFAULT_TIMEOUT_MS),
    })
    if (!res.ok) return json({ ok: false, status: res.status })
    return json({ ok: true, text: (await res.text()).slice(0, MAX_TEXT_CHARS) })
  } catch {
    return json({ ok: false, status: 0 })
  }
}
