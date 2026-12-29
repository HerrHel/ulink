/**
 * 下单全流程：真实 pay 函数 + 真实迁移 + 假渠道。
 * 数据库客户端与真实 SDK 同形：rpc() 返回的对象只有 then，没有 catch。
 * 旧缺陷（2026-12-26 线上）：对它链 .catch 同步抛错，两个渠道下单全部 500，
 * 而当时的假客户端返回普通 Promise，测不出来。
 */
import type { PGlite } from '@electric-sql/pglite'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Module, { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { INTERNAL_HEADER, signInternal } from '../_shared/internal-call'
import { makeUser, openDb, run, su } from './harness'

const FN_DIR = resolve('cloudbase/functions/pay')
const require = createRequire(import.meta.url)
let db: PGlite
let server: Server
let channelDown = false
let created = 0
let queue: Promise<unknown> = Promise.resolve()
const rdb = {
  rpc(name: string, args: Record<string, unknown> = {}) {
    const keys = Object.keys(args)
    const sql = `SELECT ${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) AS v`
    const p = queue.then(async () => {
      const r = await run<{ v: unknown }>(db, 'service_role', null, sql, keys.map((k) => args[k]))
      return { data: r.rows[0]?.v ?? null, error: r.error ?? null }
    })
    queue = p
    return { then: p.then.bind(p) }
  },
}
const channel = (extra: object) => ({
  isWxpayConfigured: () => true,
  isAlipayConfigured: () => true,
  queryOrder: async () => ({ paid: false }),
  closeOrder: async () => {},
  ...extra,
})
const make = (url: string) => async () => {
  created++
  if (channelDown) throw new Error('down')
  return { codeUrl: url, payUrl: url }
}

const M = Module as unknown as { _load: (r: string, ...rest: unknown[]) => unknown }
const originalLoad = M._load

async function call(uid: string, body: object) {
  const { port } = server.address() as AddressInfo
  const r = await fetch(`http://127.0.0.1:${port}/`, {
    method: 'POST',
    headers: { authorization: `Bearer ${uid}`, 'content-type': 'application/json', origin: 'https://ulink.ren' },
    body: JSON.stringify(body),
  })
  return { status: r.status, body: (await r.json()) as Record<string, any> }
}

beforeAll(async () => {
  db = await openDb()
  Object.assign(process.env, { CLOUDBASE_ENV_ID: 'test-env', CLOUDBASE_APIKEY: 'test', ALLOWED_ORIGINS: 'https://ulink.ren' })
  M._load = function (this: unknown, r: string, ...rest: unknown[]) {
    if (r === '@cloudbase/node-sdk') return { init: () => ({ rdb: () => rdb }) }
    if (r === './cb-auth.js') return { verifyCbToken: async (h: string) => ({ ok: true, uid: h.split(' ')[1] }) }
    if (r === './lib/wxpay.js') return channel({ createNativeOrder: make('weixin://pay/test') })
    if (r === './lib/alipay.js') return channel({ createOrder: make('https://alipay.test/pay') })
    return originalLoad.call(this, r, ...rest)
  }
  const http = require('node:http') as typeof import('node:http')
  const create = http.createServer
  http.createServer = ((...a: Parameters<typeof create>) => {
    server = create(...a)
    const listen = server.listen.bind(server)
    server.listen = ((_p: unknown, cb?: () => void) => listen(0, '127.0.0.1', cb)) as never
    return server
  }) as typeof create
  try { require(resolve(FN_DIR, 'index.js')) } finally { http.createServer = create }
  if (!server.listening) await new Promise((r) => server.once('listening', r))
})
afterAll(async () => {
  M._load = originalLoad
  server?.closeAllConnections()
  server?.close()
  await queue
  await db?.close()
})

describe('pay 下单', () => {
  for (const ch of ['wechat', 'alipay']) {
    it(`${ch}：建单成功并返回支付码；再次下单复用同一笔`, async () => {
      await makeUser(db, `p-${ch}`)
      const before = created
      const a = await call(`p-${ch}`, { action: 'create', planId: 'plus_monthly', channel: ch })
      expect(a.status).toBe(200)
      expect(a.body).toMatchObject({ ok: true, channel: ch, amountCents: 1500 })
      expect(a.body.qrCode).toBeTruthy()
      const b = await call(`p-${ch}`, { action: 'create', planId: 'plus_monthly', channel: ch })
      expect(b.body).toMatchObject({ ok: true, orderId: a.body.orderId, reused: true })
      expect(created - before).toBe(1)
      // 查单要带回 payUrl，否则轮询一次后「跳转网页支付」就消失
      const s = await call(`p-${ch}`, { action: 'status', orderId: a.body.orderId })
      expect(s.body.order).toMatchObject({ qrCode: a.body.qrCode, payUrl: a.body.payUrl })
    })
  }

  it('渠道故障：返回 channel_error，订单记为失败', async () => {
    await makeUser(db, 'p-down')
    channelDown = true
    const r = await call('p-down', { action: 'create', planId: 'plus_monthly', channel: 'wechat' })
    channelDown = false
    expect(r).toMatchObject({ status: 502, body: { error: 'channel_error' } })
    expect(await su(db, `SELECT status FROM orders WHERE user_id = 'p-down'`)).toEqual([{ status: 'failed' }])
  })

  it('查过期订单：正常关单，不报 500', async () => {
    await makeUser(db, 'p-exp')
    const a = await call('p-exp', { action: 'create', planId: 'plus_monthly', channel: 'wechat' })
    await su(db, `UPDATE orders SET created_at = now() - interval '2 hours', expires_at = now() - interval '1 hour' WHERE user_id = 'p-exp'`)
    const r = await call('p-exp', { action: 'status', orderId: a.body.orderId })
    expect(r.status).toBe(200)
    expect(r.body.order.status).toBe('failed')
  })
})

describe('原路退款内部入口', () => {
  const send = async (refundNo: unknown, sig?: string) => {
    const { port } = server.address() as AddressInfo
    const r = await fetch(`http://127.0.0.1:${port}/pay/internal/refund`, { method: 'POST', body: JSON.stringify({ refundNo }), headers: sig ? { [INTERNAL_HEADER]: sig } : {} })
    return { status: r.status, body: await r.json() }
  }
  it('没有签名、别的用途、别的单号一律 403', async () => {
    for (const sig of [undefined, signInternal('test', 'reconcile'), signInternal('test', 'refund:RF_b'), signInternal('other', 'refund:RF_a')]) {
      expect((await send('RF_a', sig)).status).toBe(403)
    }
    expect((await send(undefined, signInternal('test', 'refund:undefined'))).status).toBe(403)
  })
  it('签名正确但没有已确认的记录：不退款', async () => {
    expect(await send('RF_a', signInternal('test', 'refund:RF_a'))).toMatchObject({ status: 200, body: { ok: false, error: expect.stringContaining('已过期') } })
  })
})
