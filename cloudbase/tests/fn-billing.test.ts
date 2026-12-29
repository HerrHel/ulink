/**
 * pay / ai-api 的计费出口：真实函数代码 + 真实迁移 + 假渠道、假模型。
 * 查单兜底不能因为用了红包就拒绝发货，也不能在渠道状态不明时关单；AI 没给出结果必须退次数。
 */
import type { PGlite } from '@electric-sql/pglite'
import type { Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import Module, { createRequire } from 'node:module'
import { createCipheriv, createSign, generateKeyPairSync } from 'node:crypto'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { makeUser, openDb, rpc, run, su } from './harness'

type J = Record<string, unknown>
const require = createRequire(import.meta.url)
const realFetch = globalThis.fetch
const ORIGINAL_ENV = { ...process.env }
let db: PGlite
let pay: Server
let ai: Server
let channelKey = ''
/** 外部请求（支付宝网关 / 模型）的假返回 */
let outside: () => unknown = () => ({})

let queue: Promise<unknown> = Promise.resolve()
const rdb = {
  rpc(name: string, args: J = {}) {
    const keys = Object.keys(args)
    const sql = `SELECT ${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) AS v`
    const p = queue.then(async () => {
      const r = await run<{ v: unknown }>(db, 'service_role', null, sql, keys.map((k) => args[k]))
      return { data: r.rows[0]?.v ?? null, error: r.error?.message ?? null }
    })
    queue = p
    return p
  },
}

const M = Module as unknown as { _load: (r: string, ...rest: unknown[]) => unknown }
const originalLoad = M._load

async function boot(fn: string): Promise<Server> {
  const http = require('node:http') as typeof import('node:http')
  const create = http.createServer
  let server!: Server
  http.createServer = ((...a: Parameters<typeof create>) => {
    server = create(...a)
    const listen = server.listen.bind(server)
    server.listen = ((_port: unknown, cb?: () => void) => listen(0, '127.0.0.1', cb)) as never
    return server
  }) as typeof create
  try { require(resolve('cloudbase/functions', fn, 'index.js')) } finally { http.createServer = create }
  if (!server.listening) await new Promise((r) => server.once('listening', r))
  return server
}

async function post(server: Server, path: string, uid: string, body: J) {
  const r = await realFetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${uid}`, 'content-type': 'application/json', origin: 'http://localhost:5173' },
    body: JSON.stringify(body),
  })
  return { status: r.status, body: await r.json() as J }
}

beforeAll(async () => {
  db = await openDb()
  const keys = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  channelKey = keys.privateKey
  Object.assign(process.env, {
    WXPAY_APPID: 'app', WXPAY_MCHID: 'm1', WXPAY_SERIAL_NO: 'S', WXPAY_PRIVATE_KEY: keys.privateKey, WXPAY_APIV3_KEY: 'k'.repeat(32),
    WXPAY_PUBLIC_KEY: keys.publicKey, WXPAY_PUBLIC_KEY_ID: 'PUB_KEY_ID_1', WXPAY_NOTIFY_URL: 'https://example.test/n',
    CLOUDBASE_ENV_ID: 'test-env', CLOUDBASE_APIKEY: 'test', LLM_API_KEY: 'test', ALLOWED_ORIGINS: 'http://localhost:5173',
    ALIPAY_APP_ID: 'app', ALIPAY_PRIVATE_KEY: keys.privateKey, ALIPAY_PUBLIC_KEY: keys.publicKey,
  })
  M._load = function (this: unknown, r: string, ...rest: unknown[]) {
    if (r === '@cloudbase/node-sdk') return { init: () => ({ rdb: () => rdb }) }
    if (r === './cb-auth.js') return { verifyCbToken: async (h: string) => ({ ok: true, uid: String(h).split(' ')[1] }) }
    return originalLoad.call(this, r, ...rest)
  }
  globalThis.fetch = (async () => new Response(JSON.stringify(outside()))) as typeof fetch
  pay = await boot('pay')
  ai = await boot('ai-api')
})
afterAll(async () => {
  M._load = originalLoad
  globalThis.fetch = realFetch
  process.env = ORIGINAL_ENV
  for (const s of [pay, ai]) { s?.closeAllConnections(); s?.close() }
  await queue
  await db?.close()
})

describe('账单与封禁', () => {
  it('账单备注不把付款截止时间当有效期；兑换码单独给字段', async () => {
    await makeUser(db, 'bill-1')
    const rows = [
      { id: 'b1', plan_id: 'plus_monthly', amount_cents: 1500, channel: 'alipay', status: 'paid', expires_at: '2026-12-26T00:00:00Z' },
      { id: 'b2', plan_id: 'plus_monthly', amount_cents: 0, channel: 'redeem', status: 'paid', idempotency_key: 'CODE0001' },
    ]
    const chain: J = {}
    for (const k of ['select', 'eq', 'in', 'order']) chain[k] = () => chain
    chain.range = async () => ({ data: rows, count: 2 })
    ;(rdb as J).from = () => chain
    const r = await post(pay, '/', 'bill-1', { action: 'transactions' })
    const list = r.body.list as J[]
    expect(JSON.stringify(list)).not.toContain('有效期至')
    expect(list.map((x) => [x.planId, x.redeemCode])).toEqual([['plus_monthly', null], ['plus_monthly', 'CODE0001']])
  })
  it('封禁账号下单返回 403 account_banned，不是“服务繁忙”', async () => {
    await makeUser(db, 'ban-pay')
    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ('ban-pay', now() + interval '1 day')
                  ON CONFLICT (user_id) DO UPDATE SET banned_until = EXCLUDED.banned_until`)
    expect(await post(pay, '/', 'ban-pay', { action: 'create', planId: 'plus_monthly', channel: 'alipay' }))
      .toEqual({ status: 403, body: { error: 'account_banned' } })
  })
})

describe('微信退款结果回调', () => {
  async function push(event: string, over: J = {}, forge = false) {
    const c = createCipheriv('aes-256-gcm', 'k'.repeat(32), 'nonce1234567')
    const plain = JSON.stringify({ mchid: 'm1', out_trade_no: 'wr1', out_refund_no: 'RF_wr1', refund_status: event.slice(7), amount: { refund: 1500 }, ...over })
    const ciphertext = Buffer.concat([c.update(plain, 'utf8'), c.final(), c.getAuthTag()]).toString('base64')
    const body = JSON.stringify({ event_type: event, resource: { ciphertext, nonce: 'nonce1234567' } })
    const ts = String(Math.floor(Date.now() / 1000))
    const signature = createSign('RSA-SHA256').update(`${ts}\nn\n${forge ? 'x' : body}\n`).sign(channelKey, 'base64')
    const r = await realFetch(`http://127.0.0.1:${(pay.address() as AddressInfo).port}/notify/wechat`, { method: 'POST', body, headers: {
      'wechatpay-timestamp': ts, 'wechatpay-nonce': 'n', 'wechatpay-serial': 'PUB_KEY_ID_1', 'wechatpay-signature': signature,
    } })
    return r.status
  }
  const saved = async () => (await su<{ f: J | null }>(db, `SELECT raw_callback->'refund_failed' AS f FROM orders WHERE id = 'wr1'`))[0].f

  it('退款成功、伪造、别的商户都不记；异常要记下；没记上就让微信重推', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    await makeUser(db, 'wr-user')
    await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, paid_at, refunded_cents)
      VALUES ('wr1', 'wr-user', 'plus_monthly', 1500, 'wechat', 'refunded', 'wr1', now(), 1500)`)
    expect(await push('REFUND.SUCCESS')).toBe(200)
    expect(await push('REFUND.ABNORMAL', {}, true)).toBe(400)
    expect(await push('REFUND.ABNORMAL', { mchid: 'other' })).toBe(400)
    expect(await saved()).toBeNull()

    const down = vi.spyOn(rdb, 'rpc').mockResolvedValueOnce({ data: null, error: 'down' })
    expect(await push('REFUND.ABNORMAL')).toBe(500)
    expect(error.mock.calls.flat().join()).toContain('CRITICAL')
    down.mockRestore()
    expect(await push('REFUND.ABNORMAL')).toBe(200)
    expect(await saved()).toMatchObject({ refund_no: 'RF_wr1', status: 'ABNORMAL', cents: 1500 })
    vi.restoreAllMocks()
    await su(db, `DELETE FROM orders WHERE id = 'wr1'`)
  })
})

describe('支付宝查单兜底', () => {
  /** 建一笔已过期、回调没到的订单，再由前端查单 */
  async function expiredStatus(uid: string, node: J) {
    await makeUser(db, uid)
    const o = await rpc<J>(db, 'service_role', null, `create_payment_order($1, 'plus_monthly', 'alipay', 30)`, [uid])
    await su(db, `UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = $1`, [o.order_id])
    outside = () => ({ alipay_trade_query_response: node })
    const r = await post(pay, '/', uid, { action: 'status', orderId: o.order_id, sync: true })
    return (r.body.order as J).status
  }

  it('用了红包、实付小于订单额：照常发货', async () => {
    expect(await expiredStatus('q-coupon', {
      code: '10000', trade_status: 'TRADE_SUCCESS', trade_no: 'T1', total_amount: '15.00', buyer_pay_amount: '0.00',
    })).toBe('paid')
    expect(await su(db, `SELECT plan_id, status FROM entitlements WHERE user_id = 'q-coupon'`))
      .toEqual([{ plan_id: 'plus_monthly', status: 'active' }])
  })

  it('系统繁忙、已收款但缺金额：都不关单；渠道没有这笔交易才关', async () => {
    expect(await expiredStatus('q-busy', { code: '20000', sub_code: 'isp.unknow-error' })).toBe('pending')
    expect(await expiredStatus('q-noamount', { code: '10000', trade_status: 'TRADE_SUCCESS', trade_no: 'T2' })).toBe('pending')
    expect(await expiredStatus('q-none', { code: '40004', sub_code: 'ACQ.TRADE_NOT_EXIST' })).toBe('failed')
  })
})

describe('对账入口与定时任务', () => {
  it('没有签名、或用户令牌都进不来；定时任务能唤起并补发会员', async () => {
    await makeUser(db, 'rec-1')
    const o = await rpc<J>(db, 'service_role', null, `create_payment_order($1, 'plus_monthly', 'alipay', 30)`, ['rec-1'])
    await su(db, `UPDATE orders SET created_at = now() - interval '10 minutes' WHERE id = $1`, [o.order_id])
    outside = () => ({ alipay_trade_query_response: { code: '10000', trade_status: 'TRADE_SUCCESS', trade_no: 'T-rec', total_amount: '15.00' } })
    expect((await post(pay, '/pay/internal/reconcile', 'rec-1', {})).status).toBe(403)

    // 定时任务请求的是线上域名：这里把它转到本地的 pay，其余仍是假渠道
    const channelFetch = globalThis.fetch
    const paths: string[] = []
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      if (!String(url).startsWith('https://ulink.ren')) return channelFetch(url, init)
      const path = String(url).slice('https://ulink.ren'.length)
      paths.push(path)
      return realFetch(`http://127.0.0.1:${(pay.address() as AddressInfo).port}${path}`, init)
    }) as typeof fetch
    try {
      const { main_handler } = require(resolve('cloudbase/functions/maintenance/index.js')) as { main_handler: (e: J) => Promise<J> }
      expect(await main_handler({ Type: 'Timer', TriggerName: 'billing-reconcile' })).toMatchObject({ ok: true, reconcile: { errors: 0 } })
      expect(await su(db, `SELECT status FROM orders WHERE id = $1`, [o.order_id])).toEqual([{ status: 'paid' }])
      expect(await su(db, `SELECT ran_at > now() - interval '1 minute' AS ok FROM private.billing_job`)).toEqual([{ ok: true }])
      // 没有要查的订单：不再唤起
      const calls = vi.spyOn(rdb, 'rpc')
      try {
        expect(await main_handler({ TriggerName: 'billing-reconcile' })).toMatchObject({ ok: true, pendingOrders: 0 })
        expect(calls.mock.calls.map(([, args]) => args?.p_finished)).toEqual([false, true])
      } finally { calls.mockRestore() }
      expect(paths).toEqual(['/pay/internal/reconcile'])
    } finally { globalThis.fetch = channelFetch }
  })

  it('缺失计数不能标记对账成功，缺失备份回执必须报警', async () => {
    const { main_handler } = require(resolve('cloudbase/functions/maintenance/index.js'))
    const calls = vi.spyOn(rdb, 'rpc')
    try {
      calls.mockResolvedValueOnce({ data: {}, error: null })
      await expect(main_handler({ TriggerName: 'billing-reconcile' })).rejects.toThrow('invalid counters')
      expect(calls).toHaveBeenCalledTimes(1)
      calls.mockResolvedValueOnce({ data: { ok: true }, error: null })
      await expect(main_handler({ TriggerName: 'daily-backup' })).rejects.toThrow('incomplete backup receipt')
    } finally { calls.mockRestore() }
  })
})

describe('下单复用', () => {
  it('同一设备 30 分钟内再点还是原订单，改价后按新价新建；换手机不给电脑版链接', async () => {
    await makeUser(db, 'r-buyer')
    const buy = async (isMobile = false) =>
      (await post(pay, '/', 'r-buyer', { action: 'create', planId: 'plus_monthly', channel: 'alipay', isMobile })).body
    const first = await buy()
    expect(first).toMatchObject({ ok: true, amountCents: 1500 })
    const again = await buy()
    expect(again).toMatchObject({ ok: true, reused: true, orderId: first.orderId, qrCode: first.qrCode, payUrl: first.payUrl })
    expect(again.planName).toBe(first.planName)

    const phone = await buy(true)
    expect(phone.orderId).not.toBe(first.orderId)
    expect(phone.payUrl).not.toBe(first.payUrl)

    await su(db, `UPDATE plans SET price_cents = 1800 WHERE id = 'plus_monthly'`)
    expect(await buy()).toMatchObject({ ok: true, amountCents: 1800 })
    await su(db, `UPDATE plans SET price_cents = 1500 WHERE id = 'plus_monthly'`)
  })
})

describe('ai-api 找网站', () => {
  it('没有可用结果就退还，有结果才算 1 次', async () => {
    await makeUser(db, 'c-empty')
    const ask = async (content: string) => {
      outside = () => ({ choices: [{ message: { content } }] })
      await post(ai, '/?action=candidates', 'c-empty', { type: 'intent', query: '画图' })
      return (await su<{ used: number }>(db, `SELECT used FROM ai_trial_usage WHERE user_id = 'c-empty'`))[0].used
    }
    expect(await ask('[]')).toBe(0)
    expect(await ask('[{"title":"a","url":"not-a-url"}]')).toBe(0)
    expect(await ask('抱歉，我不知道')).toBe(0)
    expect(await ask('[{"title":"Excalidraw","url":"https://excalidraw.com"}]')).toBe(1)
  })
})
