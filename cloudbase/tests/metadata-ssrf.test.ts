/** 网页抓取只连校验过的 IP：域名第二次解析改指内网也没用。 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { gzipSync } from 'node:zlib'
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest'

const dns = vi.hoisted(() => ({ resolve4: vi.fn(), resolve6: vi.fn(async () => [] as string[]) }))
vi.mock('node:dns/promises', () => ({ ...dns, default: dns }))

import { requestPinned } from '../_shared/pinned-request'

let server: http.Server
let port = 0
const seen: string[] = []
beforeAll(async () => {
  server = http.createServer((q, s) => {
    seen.push(`${q.headers.host}${q.url}`)
    if (q.url === '/go') return void s.writeHead(302, { Location: 'http://evil.test/' }).end('x')
    if (q.url === '/slow') return
    s.writeHead(200, { 'Content-Type': 'text/html', 'Content-Encoding': 'gzip' }).end(gzipSync('<title>你好</title>'))
  })
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r) })
  port = (server.address() as AddressInfo).port
})
afterAll(() => { server.closeAllConnections(); server.close() })
afterEach(() => { vi.unstubAllGlobals(); vi.doUnmock('../_shared/pinned-request'); vi.resetModules() })

it('连指定 IP，Host 仍是原域名，正文自动解压', async () => {
  const r = await requestPinned(new URL(`http://no-such-host.invalid:${port}/a?b=1`), ['127.0.0.1'])
  expect(seen.at(-1)).toBe(`no-such-host.invalid:${port}/a?b=1`)
  expect([r.status, r.headers.get('content-type'), await r.text()]).toEqual([200, 'text/html', '<title>你好</title>'])
})

it('不自动跟随重定向；超时会中断；没有 IP 直接拒绝', async () => {
  const u = (p: string) => new URL(`http://x.invalid:${port}${p}`)
  const r = await requestPinned(u('/go'), ['127.0.0.1'])
  expect([r.status, r.headers.get('location')]).toEqual([302, 'http://evil.test/'])
  await r.body?.cancel()
  await expect(requestPinned(u('/slow'), ['127.0.0.1'], { signal: AbortSignal.timeout(100) })).rejects.toThrow()
  await expect(requestPinned(u('/'), [])).rejects.toThrow('pinned address')
})

async function extract(url: string, answers: Record<string, string[][]>, pages: Record<string, () => Response>) {
  vi.resetModules()
  dns.resolve4.mockClear()
  const connected: string[] = []
  vi.doMock('../_shared/pinned-request', () => ({
    requestPinned: async (u: URL, ips: string[]) => { connected.push(`${u.hostname}@${ips.join()}`); return pages[u.hostname]() },
  }))
  dns.resolve4.mockImplementation(async (h: string) => { const q = answers[h] ?? []; return (q.length > 1 ? q.shift() : q[0]) ?? [] })
  const direct: string[] = []
  vi.stubGlobal('fetch', async (u: string) => { direct.push(String(u)); return new Response('{}', { status: String(u).includes('/auth/v1/') ? 200 : 404 }) })
  const { onRequest } = await import('../../functions/api/extract-metadata')
  const res = await onRequest({
    request: new Request('https://ulink.ren/api/extract-metadata', { method: 'POST', body: JSON.stringify({ url }), headers: { Authorization: 'Bearer t' } }), env: {},
  } as never)
  const body = await res.json() as { title?: string }
  return { status: res.status, body, connected, direct }
}
const page = (t: string) => () => new Response(`<title>${t}</title>`, { headers: { 'content-type': 'text/html' } })

it('连接用的就是校验过的 IP，不再按域名访问', async () => {
  const r = await extract('http://ok.example/', { 'ok.example': [['93.184.216.34']] }, { 'ok.example': page('OK') })
  expect(r.body.title).toBe('OK')
  expect(r.connected).toEqual(['ok.example@93.184.216.34'])
  expect(r.direct.filter((u) => u.includes('//ok.example'))).toEqual([])
})

it('先公网后内网、跳到内网域名、混入内网地址：都不连接', async () => {
  const a = await extract('http://re.sub.example/', { 're.sub.example': [['93.184.216.34'], ['127.0.0.1']] }, {})
  expect([a.status, a.connected, dns.resolve4.mock.calls.length > 1]).toEqual([200, [], true])
  const b = await extract('http://hop.sub.example/', { 'hop.sub.example': [['93.184.216.34']], 'in.example': [['169.254.169.254']] },
    { 'hop.sub.example': () => new Response(null, { status: 302, headers: { Location: 'http://in.example/' } }) })
  expect(b.connected).toEqual(['hop.sub.example@93.184.216.34'])
  const c = await extract('http://mix.example/', { 'mix.example': [['93.184.216.34', '10.0.0.1']] }, {})
  expect([c.status, c.connected]).toEqual([400, []])
})
