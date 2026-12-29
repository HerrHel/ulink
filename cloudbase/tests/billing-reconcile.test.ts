/**
 * 自动对账与异常收款提醒：真实迁移 + 真实对账代码 + 假渠道。
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { createRequire } from 'node:module'
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { INTERNAL_HEADER, signInternal, verifyInternal } from '../_shared/internal-call'
import { sendAlerts, sendBillingAlerts } from '../_shared/admin-core'
import { makeUser, openDb, rpc as call, su } from './harness'
// @ts-expect-error 云函数为 CJS，无类型声明
import { reconcileOrders } from '../functions/pay/lib/reconcile.js'

type J = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const U = 'buyer'
let db: PGlite
const rpc = (name: string, args: J = {}) => {
  const keys = Object.keys(args)
  return call<any>(db, 'service_role', null, `${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`, // eslint-disable-line @typescript-eslint/no-explicit-any
    keys.map((k) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k])))
}

beforeAll(async () => { db = await openDb(); await makeUser(db, U) })
afterAll(async () => { await db.close() })
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  await su(db, `DELETE FROM orders`)
  await su(db, `DELETE FROM entitlements`)
  await su(db, `DELETE FROM private.order_checks`)
  await su(db, `DELETE FROM private.billing_alerts_sent`)
})

/** ageMin：下单距今分钟数；付款期限为下单后 30 分钟 */
async function order(id: string, { ageMin = 10, channel = 'wechat', status = 'pending', user = U }: { ageMin?: number; channel?: string; status?: string; user?: string } = {}) {
  await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, created_at, expires_at)
    VALUES ($1, $2, 'plus_monthly', 1500, $3, $4, $1, now() - make_interval(mins => $5::int), now() - make_interval(mins => $5::int - 30))`, [id, user, channel, status, ageMin])
}
const paid = (over: J = {}) => ({ tradeState: 'SUCCESS', paidCents: 1500, channelOrderId: 'T1', raw: {}, ...over })
const reconcile = (query: (channel: string, id: string) => unknown) => reconcileOrders({ rpc, query: async (c: string, id: string) => query(c, id) })
const statusOf = async (id: string) => (await su<J>(db, `SELECT status FROM orders WHERE id = $1`, [id]))[0].status
const check = async (id: string) => (await su<J>(db, `SELECT state, errors, done FROM private.order_checks WHERE order_id = $1`, [id]))[0]
/** 让已查过的订单重新到期可查 */
const rewind = () => su(db, `UPDATE private.order_checks SET checked_at = now() - interval '2 hours'`)
const daysLeft = async () => (await su<J>(db, `SELECT round(extract(epoch FROM expires_at - now()) / 86400)::int AS d FROM entitlements WHERE user_id = $1`, [U]))[0]?.d

describe('自动对账', () => {
  it('通知没到、已付款的订单补发会员，再跑不会重复发', async () => {
    await order('o1')
    expect(await reconcile(() => paid())).toEqual({ checked: 1, settled: 1, errors: 0 })
    expect(await statusOf('o1')).toBe('paid')
    expect(await daysLeft()).toBe(30)
    await rewind()
    expect((await reconcile(() => paid())).checked).toBe(0)
    expect(await daysLeft()).toBe(30)
  })
  it('已经被判超时关闭的订单，查到付款照样补发', async () => {
    await order('o1', { ageMin: 300, status: 'failed', channel: 'alipay' })
    await reconcile(() => paid())
    expect(await statusOf('o1')).toBe('paid')
  })
  it('没付款：未过期不关单，过期才关；过期满一天后不再查', async () => {
    await order('fresh')
    await order('expired', { ageMin: 60 })
    await order('old', { ageMin: 60 * 26 })
    await order('typing', { ageMin: 60 })
    await reconcile((_c, id) => ({ tradeState: id === 'typing' ? 'USERPAYING' : 'NOTPAY' }))
    expect(await Promise.all(['fresh', 'expired', 'old', 'typing'].map(statusOf))).toEqual(['pending', 'failed', 'failed', 'pending'])
    expect((await check('expired')).done).toBe(false)
    expect((await check('old')).done).toBe(true)
    // 支付宝可能在本地过期后才付：下一轮仍会查到并补发
    await rewind()
    await reconcile((_c, id) => (id === 'expired' ? paid() : { tradeState: 'NOTPAY' }))
    expect(await statusOf('expired')).toBe('paid')
  })
  it('微信没有这笔单按未付款处理；查询出错不关单、不影响其他订单', async () => {
    await order('none', { ageMin: 60 })
    await order('boom', { ageMin: 61 })
    await order('noamount', { ageMin: 62 })
    await order('good', { ageMin: 63 })
    const r = await reconcile((_c, id) => {
      if (id === 'none') throw Object.assign(new Error('404'), { status: 404, code: 'ORDER_NOT_EXIST' })
      if (id === 'boom') throw Object.assign(new Error('gateway'), { status: 404 })
      return paid(id === 'noamount' ? { paidCents: null } : {})
    })
    expect(r).toEqual({ checked: 4, settled: 1, errors: 2 })
    expect(await Promise.all(['none', 'boom', 'noamount', 'good'].map(statusOf))).toEqual(['failed', 'pending', 'pending', 'paid'])
  })
  it('不查：刚下单、已付款、兑换码、超过 30 天；刚查过的要隔一阵', async () => {
    await order('new', { ageMin: 1 })
    await order('done', { status: 'paid' })
    await order('code', { channel: 'redeem' })
    await order('ancient', { ageMin: 60 * 24 * 31 })
    await order('o1')
    const seen: string[] = []
    const look = (_c: string, id: string) => { seen.push(id); return { tradeState: 'NOTPAY' } }
    await reconcile(look)
    await reconcile(look)
    expect(seen).toEqual(['o1'])
  })
})

describe('异常收款提醒', () => {
  const ports = (notify = vi.fn(async (_s: string, _t: string) => {})) => ({ rpc, notify })

  it('金额不符：不发会员，邮件只发一次；标记处理后从待办消失', async () => {
    await order('o1')
    await reconcile(() => paid({ paidCents: 1 }))
    expect(await daysLeft()).toBeUndefined()
    const p = ports()
    expect(await sendBillingAlerts(p, 'https://admin.example.test')).toBe(1)
    expect(p.notify.mock.calls[0][1]).toMatch(/实付金额与订单不符[\s\S]*0\.01 元（微信）[\s\S]*o1[\s\S]*T1/)
    expect(p.notify.mock.calls[0][1]).not.toContain('@')
    expect(await sendBillingAlerts(p, '')).toBe(0)
    expect((await rpc('admin_read', { p_view: 'overview' })).unfulfilled).toBe(1)

    const write = (op: string) => rpc('admin_write', { p_actor: 'boss', p_op_id: op.padEnd(16, '0'), p_op: 'resolve', p_args: { orderId: 'o1', note: '已退' } })
    expect(await write('a')).toMatchObject({ ok: true, action: 'admin_resolve', detail: { reason: 'amount_mismatch' } })
    expect(await write('b')).toEqual({ ok: false, reason: 'not_unfulfilled' })
    expect((await rpc('admin_read', { p_view: 'overview' })).unfulfilled).toBe(0)
    expect(await rpc('admin_read', { p_view: 'orders', p_filter: 'unfulfilled' })).toEqual([])
  })
  it('永久会员多付：会员不变，登记全额退款后自动算处理完', async () => {
    await su(db, `INSERT INTO entitlements (user_id, plan_id) VALUES ($1, 'plus_yearly')`, [U])
    await order('o1')
    await reconcile(() => paid())
    expect((await rpc('list_billing_alerts'))[0]).toMatchObject({ order_id: 'o1', reason: 'already_permanent' })
    await rpc('mark_order_refunded', { p_order_id: 'o1', p_cents: 1500, p_raw: {} })
    expect(await rpc('list_billing_alerts')).toEqual([])
    expect(await su(db, `SELECT expires_at FROM entitlements WHERE user_id = $1`, [U])).toEqual([{ expires_at: null }])
  })
  it('发信失败不登记，下一轮再发', async () => {
    await order('o1', { user: 'deleted:abc' })
    await reconcile(() => paid())
    await expect(sendBillingAlerts(ports(vi.fn(async () => { throw new Error('smtp') })), '')).rejects.toThrow('smtp')
    expect(await sendBillingAlerts(ports(), '')).toBe(1)
  })
  it('连续 6 次查不到结果才提醒；中间查到一次就重新计', async () => {
    await order('o1')
    const fail = () => { throw new Error('gateway') }
    const run = async (n: number, q: () => unknown) => { for (let i = 0; i < n; i++) { await rewind(); await reconcile(q) } }
    await run(5, fail)
    await run(1, () => ({ tradeState: 'NOTPAY' }))
    await run(5, fail)
    expect(await rpc('list_billing_alerts')).toEqual([])
    await run(1, fail)
    expect(await rpc('list_billing_alerts')).toMatchObject([{ order_id: 'o1', reason: 'uncertain' }])
    expect((await rpc('admin_read', { p_view: 'overview' })).uncertain).toBe(1)
  })
})

describe('已注销账号待删除提醒', () => {
  const ports = (notify = vi.fn(async (_s: string, _t: string) => {})) => ({ rpc, notify })
  const alerts = async () => (await rpc('billing_job')).alerts
  beforeEach(async () => {
    await su(db, 'DELETE FROM private.closed_accounts')
    await su(db, `DELETE FROM auth.users WHERE sub LIKE 'gone%'`)
  })
  const close = async (uid: string, ago: string) => {
    await makeUser(db, uid)
    await su(db, `INSERT INTO private.closed_accounts (uid_hash, closed_at) VALUES (private.uid_hash($1), now() - $2::interval)`, [uid, ago])
  }

  it('刚注销 5 分钟内不提醒；之后提醒一次，隔 24 小时再提醒，删完即停；邮件不含邮箱', async () => {
    await close('gone1', '1 minute')
    expect(await alerts()).toBe(0)
    await su(db, `UPDATE private.closed_accounts SET closed_at = '2026-12-31T10:00:00+08'::timestamptz - interval '10 days'`)
    expect(await alerts()).toBe(1)
    const p = ports()
    expect(await sendAlerts(p, 'https://admin.example.test')).toBe(1)
    expect(p.notify.mock.calls[0].join()).toMatch(/1 个已注销账号待删除[\s\S]*12月21日[\s\S]*12月24日 前删除[\s\S]*admin\.example\.test/)
    expect(p.notify.mock.calls[0].join()).not.toMatch(/@|gone1/)
    expect(await alerts()).toBe(0)
    await su(db, `UPDATE private.billing_alerts_sent SET sent_at = now() - interval '25 hours'`)
    expect(await sendAlerts(p, '')).toBe(1)
    // 又有新的：不等 24 小时，一起列出
    await close('gone2', '10 minutes')
    expect(await alerts()).toBe(2)
    await sendAlerts(p, '')
    expect(p.notify.mock.calls[2][0]).toContain('有 2 个')
    await su(db, `UPDATE private.billing_alerts_sent SET sent_at = now() - interval '8 days'`)
    await su(db, `DELETE FROM auth.users WHERE sub LIKE 'gone%'`)
    expect(await alerts()).toBe(0)
    await rpc('billing_job', { p_finished: true })
    expect(await su(db, 'SELECT * FROM private.billing_alerts_sent')).toEqual([])
  })
  it('一种提醒发不出去不影响另一种，但任务要记为失败', async () => {
    await close('gone1', '1 hour')
    await order('o1', { user: 'deleted:abc' })
    await reconcile(() => paid())
    const notify = vi.fn(async (s: string, _t: string) => { if (s.includes('收款')) throw new Error('smtp') })
    await expect(sendAlerts(ports(notify), '')).rejects.toThrow('smtp')
    expect(await rpc('list_closed_alerts')).toEqual([])
    expect(await rpc('list_billing_alerts')).toHaveLength(1)
  })
  it('只有已注销且没被封禁的账号才能自动删登录记录', async () => {
    const can = (uid: string) => rpc('closed_account_deletable', { p_uid: uid })
    expect(await can(U)).toBe(false)
    await close('gone1', '1 minute')
    expect(await can('gone1')).toBe(true)
    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ('gone1', now() + interval '1 day')`)
    expect(await can('gone1')).toBe(false)
    await su(db, `DELETE FROM user_security WHERE user_id = 'gone1'`)
  })
})

describe('内部签名', () => {
  const secret = 's'.repeat(20)
  it('只认同一用途、5 分钟内、同一密钥；缺密钥一律拒绝', () => {
    const t = Date.now()
    const h = signInternal(secret, 'reconcile', t)
    expect(verifyInternal(secret, 'reconcile', h, t + 299_000)).toBe(true)
    for (const [s, p, v, now] of [
      [secret, 'billing-alerts', h, t], [secret, 'reconcile', h, t + 301_000], [secret, 'reconcile', h, t - 301_000],
      ['other', 'reconcile', h, t], ['', 'reconcile', h, t], [secret, 'reconcile', undefined, t], [secret, 'reconcile', h.slice(0, -1), t],
    ] as [string, string, unknown, number][]) expect(verifyInternal(s, p, v, now)).toBe(false)
    expect(() => signInternal('', 'reconcile')).toThrow()
  })
  it('后台函数：签名不对拿不到任何东西，正确签名只触发提醒', async () => {
    const old = process.env.CLOUDBASE_APIKEY
    process.env.CLOUDBASE_APIKEY = secret
    const require = createRequire(import.meta.url)
    const path = require.resolve('../functions/admin-console/index.js')
    delete require.cache[path]
    const { createServer } = require(path)
    const handler = vi.fn(async () => ({ status: 200, body: { from: 'handler' }, cookies: [] }))
    const alerts = vi.fn(async () => 2)
    const server = createServer(handler, alerts) as http.Server
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const send = async (sig?: string) => {
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: 'POST', body: '{}', headers: sig ? { [INTERNAL_HEADER]: sig } : {} })
      return [r.status, await r.json()]
    }
    try {
      expect(await send()).toEqual([200, { from: 'handler' }])
      expect((await send(signInternal(secret, 'reconcile')))[0]).toBe(403)
      expect(alerts).not.toHaveBeenCalled()
      expect(await send(signInternal(secret, 'billing-alerts'))).toEqual([200, { ok: true, sent: 2 }])
      expect(handler).toHaveBeenCalledTimes(1)
    } finally {
      server.closeAllConnections(); server.close()
      if (old === undefined) delete process.env.CLOUDBASE_APIKEY; else process.env.CLOUDBASE_APIKEY = old
      delete require.cache[path]
    }
  })
})
