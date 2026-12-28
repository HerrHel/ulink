/**
 * 视频链接读取的海外中转：只认签名请求、只请求 r.jina.ai；云函数配了中转就走中转。
 */
import { describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { handleRead } from '../../../functions/_lib/probe-read.js'
import { buildSignedProbeUrl, buildSignedReadUrl } from '../../../functions/_lib/probe-sign.js'

const require = createRequire(import.meta.url)
const { readViaJina } = require('../../../cloudbase/functions/extract-video/jina-fallback.js')

const SECRET = 's'.repeat(32)
const ENDPOINT = 'https://probe.example/api/read-page'
const VIDEO = 'https://www.bilibili.com/video/BV1xQ4y1g73K/'

const page = (text: string) => vi.fn(async () => new Response(text))
const read = async (url: string, fetchImpl: ReturnType<typeof page>) =>
  handleRead(new Request(url), { signatureSecret: SECRET, fetchImpl: fetchImpl as unknown as typeof fetch })

describe('中转端点', () => {
  it('签名正确时经 r.jina.ai 读取', async () => {
    const fetchImpl = page('Title: x')
    const res = await read(await buildSignedReadUrl(ENDPOINT, SECRET, VIDEO), fetchImpl)
    expect(await res.json()).toEqual({ ok: true, text: 'Title: x' })
    expect((fetchImpl.mock.calls[0] as unknown[])[0]).toBe('https://r.jina.ai/' + VIDEO)
  })

  it('配了 Jina key 才带 Authorization', async () => {
    const fetchImpl = page('x')
    const url = await buildSignedReadUrl(ENDPOINT, SECRET, VIDEO)
    const auth = () => (fetchImpl.mock.calls[fetchImpl.mock.calls.length - 1] as unknown as [string, RequestInit])[1].headers as Record<string, string>
    await read(url, fetchImpl)
    expect(auth().Authorization).toBeUndefined()
    await handleRead(new Request(url), { signatureSecret: SECRET, jinaApiKey: 'k', fetchImpl: fetchImpl as unknown as typeof fetch })
    expect(auth().Authorization).toBe('Bearer k')
  })

  it('无签名、密钥不对、拿死链探测的签名来用，一律 403 且不外呼', async () => {
    const fetchImpl = page('x')
    for (const url of [
      `${ENDPOINT}?url=${encodeURIComponent(VIDEO)}`,
      await buildSignedReadUrl(ENDPOINT, 'o'.repeat(32), VIDEO),
      await buildSignedProbeUrl(ENDPOINT, SECRET, VIDEO),
    ]) {
      expect((await read(url, fetchImpl)).status).toBe(403)
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('内网地址与非网页协议拒绝', async () => {
    const fetchImpl = page('x')
    for (const bad of ['http://127.0.0.1/', 'file:///etc/passwd']) {
      expect((await read(await buildSignedReadUrl(ENDPOINT, SECRET, bad), fetchImpl)).status).toBe(400)
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('云函数经中转读取', () => {
  const relay = { url: ENDPOINT, secret: SECRET }

  it('整条链路：云函数签名 → 端点验签 → 拿到正文', async () => {
    const jina = page('Title: 视频标题\n正文')
    const res = await readViaJina(VIDEO, { relay, fetchImpl: (url: string) => read(url, jina) })
    expect(res).toEqual({ ok: true, text: 'Title: 视频标题\n正文' })
  })

  it('上游失败、空壳页面都算读取失败', async () => {
    const log = vi.fn()
    const viaRelay = (body: unknown) => readViaJina(VIDEO, { relay, log, fetchImpl: async () => Response.json(body) })
    expect((await viaRelay({ ok: false, status: 429 })).error).toContain('429')
    expect((await viaRelay({ ok: true, text: 'Title: YouTube\n\nSkip navigation' })).ok).toBe(false)
    expect((await viaRelay({ ok: true, text: 'Title: a\nWarning: Target URL returned error 412' })).ok).toBe(false)
  })

  it('没配中转时直连', async () => {
    const fetchImpl = page('ok')
    await readViaJina(VIDEO, { relay: { url: '', secret: '' }, fetchImpl })
    expect((fetchImpl.mock.calls[0] as unknown[])[0]).toBe('https://r.jina.ai/' + VIDEO)
  })
})

describe('部署产物', () => {
  it('Pages bundle 可直接运行，未配密钥时全部拒绝', async () => {
    const bundle = '../../../probe-pages/functions/api/read-page.js'
    const { onRequest } = await import(/* @vite-ignore */ bundle)
    const res = await onRequest({ request: new Request(await buildSignedReadUrl(ENDPOINT, SECRET, VIDEO)), env: {} })
    expect(res.status).toBe(403)
  })
})
