/**
 * cloudbase/_shared/http-kit — 云函数共享中间件契约测试
 * 锁定：CORS 未配置白名单即拒绝跨域（fail-closed）、限流只认显式 true、
 * 读 body 超限/非法/非对象的错误码，以及四个函数确实改用派生的 http-kit.js。
 */
import { describe, it, expect, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { readFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  parseAllowedOrigins,
  createCorsPolicy,
  consumeRateLimit,
  readJsonBody,
  bodyErrorCode,
} from '../../../cloudbase/_shared/http-kit.ts'

function fakeReq(chunks: string[]) {
  const req = new EventEmitter() as EventEmitter & { destroy: () => void }
  req.destroy = vi.fn()
  queueMicrotask(() => {
    for (const c of chunks) req.emit('data', Buffer.from(c))
    req.emit('end')
  })
  return req as never
}

describe('http-kit CORS', () => {
  it('未配置白名单：无 Origin 放行，跨域一律拒绝且不回 ACAO', () => {
    const p = createCorsPolicy({ allowedOrigins: parseAllowedOrigins('') })
    expect(p.isOriginAllowed('')).toBe(true)
    expect(p.isOriginAllowed('https://evil.com')).toBe(false)
    expect(p.headersFor('https://evil.com')['Access-Control-Allow-Origin']).toBeUndefined()
  })

  it('白名单命中回显 Origin；可定制头与 Max-Age', () => {
    const p = createCorsPolicy({
      allowedOrigins: parseAllowedOrigins(' https://ulink.ren , '),
      allowHeaders: 'Authorization, Content-Type',
      maxAgeSec: 600,
    })
    const h = p.headersFor('https://ulink.ren')
    expect(h['Access-Control-Allow-Origin']).toBe('https://ulink.ren')
    expect(h['Access-Control-Allow-Headers']).toBe('Authorization, Content-Type')
    expect(h['Access-Control-Max-Age']).toBe('600')
    expect(h.Vary).toBe('Origin')
  })

  it('parseAllowedOrigins 为空时用 fallback', () => {
    expect(parseAllowedOrigins(undefined, ['https://a'])).toEqual(['https://a'])
  })
})

describe('http-kit consumeRateLimit（fail-closed）', () => {
  const db = (r: unknown) => ({ rpc: vi.fn(async () => r as { data: unknown; error: unknown }) })
  it.each([
    [{ data: true, error: null }, 'ok'],
    [{ data: {}, error: null }, 'limited'],
    [{ data: false, error: null }, 'limited'],
    [{ data: null, error: { message: 'x' } }, 'error'],
  ])('%j → %s', async (r, verdict) => {
    expect(await consumeRateLimit(db(r), 'k', 1, 60)).toBe(verdict)
  })

  it('rpc 抛异常 → error 并回调日志', async () => {
    const onError = vi.fn()
    const v = await consumeRateLimit({ rpc: () => Promise.reject(new Error('boom')) }, 'k', 1, 60, onError)
    expect(v).toBe('error')
    expect(onError).toHaveBeenCalled()
  })
})

describe('http-kit readJsonBody', () => {
  it('空 body → {}', async () => {
    expect(await readJsonBody(fakeReq([]), 100)).toEqual({})
  })
  it('超限 → body_too_large', async () => {
    await readJsonBody(fakeReq(['x'.repeat(50), 'y'.repeat(60)]), 100).catch((e) =>
      expect(bodyErrorCode(e)).toBe('body_too_large'),
    )
  })
  it.each(['{bad', 'null', '[1]', '3'])('%s → invalid_json', async (raw) => {
    await expect(readJsonBody(fakeReq([raw]), 100)).rejects.toThrow('invalid_json')
  })
})

describe('派生接线', () => {
  it.each(['account', 'redeem', 'share-admin', 'pay'])('%s 使用派生的 http-kit.js 且不再手写 corsHeaders', (fn) => {
    const dir = resolve(process.cwd(), 'cloudbase/functions', fn)
    expect(existsSync(resolve(dir, 'http-kit.js'))).toBe(true)
    const src = readFileSync(resolve(dir, 'index.js'), 'utf8')
    expect(src).toContain("require('./http-kit.js')")
    expect(src).not.toMatch(/function corsHeaders\(/)
    expect(src).not.toMatch(/function sendJson\(/)
  })
})
