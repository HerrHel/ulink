/**
 * ai-chat 收到上游错误时，必须先退还次数、冲正预扣，再回应客户端：
 * 前端收到 400 会马上用同一提问标识重发，晚退会被当成新提问再扣一次。
 */
import { createRequire } from 'node:module'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterAll, beforeAll, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const FN = '../functions/ai-chat/'
const Module = require('node:module') as { _load: (id: string, ...rest: unknown[]) => unknown }
const events: string[] = []
let sent: { messages: Array<{ content: unknown }> } | null = null
const servers: http.Server[] = []
let port = 0
const load = Module._load

const listen = (s: http.Server) => new Promise<number>((ok) => {
  servers.push(s)
  s.listen(0, '127.0.0.1', () => ok((s.address() as AddressInfo).port))
})

const rpc = async (name: string) => {
  if (name === 'release_ai_turn' || name === 'settle_quota') {
    await new Promise((r) => setTimeout(r, 80))
    events.push(name)
  }
  const data: Record<string, unknown> = {
    charge_ai_turn: { ok: true, tier: 'pro', charge_id: '7' },
    reserve_quota: { ok: true, period: '2026-12' },
  }
  return { data: data[name] ?? true, error: null }
}

beforeAll(async () => {
  const upstream = await listen(http.createServer((q, r) => {
    let raw = ''
    q.on('data', (c) => { raw += c })
    q.on('end', () => { sent = JSON.parse(raw); r.writeHead(400); r.end('cannot fetch https://x.tcb.qcloud.la/u1/f.webp key=k-secret') })
  }))
  for (const [k, v] of Object.entries({
    CLOUDBASE_ENV_ID: 'e', CLOUDBASE_APIKEY: 'k', LLM_API_KEY: 'k-secret', LLM_BASE_URL: `http://127.0.0.1:${upstream}`,
    BILLING_MODE: 'enforce', ALLOWED_ORIGINS: '',
  })) vi.stubEnv(k, v)
  for (const m of ['log', 'warn', 'error'] as const) vi.spyOn(console, m).mockImplementation(() => {})

  // 函数首次用到数据库时才加载 SDK，所以替换要保留到测试结束
  Module._load = function (id, ...rest) {
    if (id === '@cloudbase/node-sdk') return { init: () => ({ rdb: () => ({ rpc }) }) }
    if (id === './cb-auth.js') return { verifyCbToken: async () => ({ ok: true, uid: 'u1' }) }
    return load.call(this, id, ...rest)
  }
  // 函数加载时就会监听固定端口：截住 listen，换成随机端口
  const spy = vi.spyOn(http.Server.prototype, 'listen').mockImplementation(function (this: http.Server) { servers.push(this); return this })
  try { require(FN + 'index.js') } finally { spy.mockRestore() }
  const chat = servers[servers.length - 1]
  await new Promise<void>((ok) => { chat.listen(0, '127.0.0.1', ok) })
  port = (chat.address() as AddressInfo).port
})
afterAll(() => {
  Module._load = load
  for (const s of servers) { s.closeAllConnections(); s.close() }
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

it('上游 400：客户端收到 502 时次数已退、预扣已冲正，且各只做一次', async () => {
  const res = await fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json', 'X-Ulink-Turn-Id': 'turn-12345678' },
    body: JSON.stringify({ messages: [{ role: 'user', content: '有哪些网站' }], stream: true }),
  })
  expect(res.status).toBe(502)
  expect(events).toEqual(['release_ai_turn', 'settle_quota'])
  expect((await res.json()).error).toContain('(400)')
  await new Promise((r) => setTimeout(r, 250))
  expect(events).toHaveLength(2)
})

it('视频关键帧由函数拉取后内联；拉不到的重试一次后保留原地址，白名单外的不拉', async () => {
  const real = globalThis.fetch
  const pulled: string[] = []
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input)
    if (url.startsWith('http://127.0.0.1')) return real(input, init)
    pulled.push(url)
    if (url.endsWith('bad.webp')) return new Response('', { status: 503 })
    return new Response(new Uint8Array([1, 2, 3]), { headers: { 'content-type': 'image/webp' } })
  })
  const good = 'https://x.tcb.qcloud.la/u1/good.webp'
  const bad = 'https://x.tcb.qcloud.la/u1/bad.webp'
  const other = 'https://example.com/a.webp'
  const image = (url: string) => ({ type: 'image_url', image_url: { url } })
  try {
    await fetch(`http://127.0.0.1:${port}/`, {
      method: 'POST',
      headers: { Authorization: 'Bearer t', 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: [{ type: 'text', text: '有哪些网站' }, image(good), image(bad), image(other)] }] }),
    })
  } finally { spy.mockRestore() }
  expect((sent!.messages[0].content as unknown[]).slice(1)).toEqual([image('data:image/webp;base64,AQID'), image(bad), image(other)])
  expect(pulled.sort()).toEqual([bad, bad, good])
})

it('上游错误正文写进日志，密钥与网址已去掉', () => {
  const lines = vi.mocked(console.error).mock.calls.map((c) => String(c[0])).filter((l) => l.includes('upstream_failed'))
  expect(lines[0]).toContain('"upstreamStatus":400')
  expect(lines[0]).toContain('cannot fetch [url] key=[key]')
})
