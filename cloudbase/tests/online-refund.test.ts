/**
 * 线上后台原路退款：真实迁移 + 真实 admin-core + 真实 pay 退款代码，只有渠道是假的（请求全部拦下，绝不外发）。
 */
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAdminHandler, seal, sendAlerts, totpAt, type AdminConfig } from '../_shared/admin-core'
import { makeUser, openDb, rpc as call, su } from './harness'
// @ts-expect-error 云函数为 CJS，无类型声明
import { explainRefundError, runRefund } from '../functions/pay/lib/channel-refund.js'
// @ts-expect-error 运维脚本为 .mjs，无类型声明
import { refundNo } from '../../scripts/admin/channel-refund.mjs'

type J = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const ORIGIN = 'https://admin.example.test'
const cfg: AdminConfig = {
  origin: ORIGIN, uid: 'boss', email: 'boss@example.test',
  totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', sessionSecret: 's'.repeat(40),
}
const envBefore = { ...process.env }
const realFetch = globalThis.fetch
let db: PGlite
let clock = Date.now()
let sent: J[] = []
let reply: (biz: J) => J | Error = () => ({})
let broken: string | null = null
const notify = vi.fn(async (_s: string, _t: string) => {})

/** 用 service_role 执行，顺带验证授权；线上 SDK 会把 NULL 变成 {}，照样模拟 */
const rpc = async (name: string, args: J = {}) => {
  if (name === broken) throw new Error('down')
  const keys = Object.keys(args)
  return (await call<J>(db, 'service_role', null, `${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')})`,
    keys.map((k) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k])))) ?? {}
}
const refundPort = vi.fn((no: string) => runRefund(rpc, no))
const handle = createAdminHandler(cfg, {
  sendCode: async () => '', verifyCode: async () => null, rpc, notify, refund: refundPort,
}, { now: () => clock })

const post = (body: J) => handle({
  origin: ORIGIN, cookie: `__Secure-ulink_admin_d=${seal(cfg, 'device', '1', clock)}`,
  body: { session: seal(cfg, 'session', '1', clock), ...body },
})
let n = 0
const newOp = () => `op-refund-0000000-${++n}`
const refund = (orderId: string, over: J = {}) => {
  clock += 30000
  return post({ action: 'write', op: 'channel_refund', opId: newOp(), code: totpAt(cfg.totpSecret, Math.floor(clock / 30000)), args: { orderId, cents: 1500, note: '测试' }, ...over })
}
const order = async (id: string) => (await su<J>(db, `SELECT status, refunded_cents, raw_callback->'refund' AS refund FROM orders WHERE id = $1`, [id]))[0]
const daysLeft = async () => Math.round(Number((await su<J>(db, `SELECT extract(epoch FROM expires_at - now()) / 86400 AS d FROM entitlements WHERE user_id = 'u1'`))[0].d))
const audits = () => su<J>(db, `SELECT uid, object_id, detail FROM audit_log WHERE action = 'admin_refund' ORDER BY id`)
const records = () => su<J>(db, `SELECT refund_no, state FROM private.channel_refunds ORDER BY refund_no`)
const addOrder = (id: string, over: J = {}) => su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, paid_at)
  VALUES ($1, 'u1', 'plus_monthly', $2, $3, $4, $1, now())`, [id, over.cents ?? 1500, over.channel ?? 'wechat', over.status ?? 'paid'])
const wx = (status: string) => () => ({ refund_id: 'wx-1', status })

beforeAll(async () => {
  db = await openDb()
  await makeUser(db, 'boss')
  await makeUser(db, 'u1')
  const k = generateKeyPairSync('rsa', { modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' } })
  Object.assign(process.env, {
    WXPAY_APPID: 'app', WXPAY_MCHID: '1', WXPAY_SERIAL_NO: 'S', WXPAY_PRIVATE_KEY: k.privateKey, WXPAY_APIV3_KEY: 'k'.repeat(32),
    WXPAY_PUBLIC_KEY: k.publicKey, WXPAY_PUBLIC_KEY_ID: 'P', WXPAY_NOTIFY_URL: 'https://example.test/n',
    ALIPAY_APP_ID: 'app', ALIPAY_PRIVATE_KEY: k.privateKey, ALIPAY_PUBLIC_KEY: k.publicKey, ALIPAY_NOTIFY_URL: 'https://example.test/a',
  })
  globalThis.fetch = (async (_u: unknown, init: RequestInit) => {
    const raw = String(init.body)
    const form = raw.startsWith('{') ? null : new URLSearchParams(raw)
    const biz: J = form ? { method: form.get('method'), ...JSON.parse(form.get('biz_content')!) } : JSON.parse(raw)
    sent.push(biz)
    const r = reply(biz)
    if (r instanceof Error) throw r
    return new Response(JSON.stringify(r), { status: r.httpStatus ?? 200 })
  }) as typeof fetch
})
afterAll(async () => {
  globalThis.fetch = realFetch
  process.env = envBefore
  await db.close()
})
beforeEach(async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {})
  sent = []
  broken = null
  reply = wx('SUCCESS')
  notify.mockClear()
  refundPort.mockClear()
  for (const t of ['private.channel_refunds', 'private.rate_limit_counters', 'orders', 'entitlements', 'audit_log']) await su(db, `DELETE FROM ${t}`)
  await su(db, `INSERT INTO entitlements (user_id, plan_id, status, source, expires_at) VALUES ('u1','plus_monthly','active','order', now() + interval '60 days')`)
  await addOrder('rw')
})

describe('正常退款', () => {
  it.each(['SUCCESS', 'PROCESSING'])('微信 %s：退剩余全额、登记、扣天数、留单号、发邮件', async (status) => {
    reply = wx(status)
    const r = await refund('rw')
    expect(r.status).toBe(200)
    expect(r.body.data).toMatchObject({ ok: true, action: 'admin_refund', detail: { cents: 1500, full_refund: true, deducted_days: 30, out_refund_no: 'RF_rw', refund_id: 'wx-1', via: 'online' } })
    expect(sent).toMatchObject([{ out_refund_no: 'RF_rw', amount: { refund: 1500, total: 1500 } }])
    expect(await order('rw')).toMatchObject({ status: 'refunded', refunded_cents: 1500, refund: { out_refund_no: 'RF_rw', refund_id: 'wx-1' } })
    expect(await daysLeft()).toBe(30)
    expect(await audits()).toMatchObject([{ uid: 'u1', object_id: 'rw' }])
    expect(notify).toHaveBeenCalledOnce()
    expect(notify.mock.calls[0].join()).toMatch(/原路退款[^]*15\.00 元[^]*rw/)
    expect(notify.mock.calls[0].join()).not.toContain('未打款')
  })

  it('支付宝；部分退过的只退剩余，单号与本机管理页一致', async () => {
    await addOrder('ra', { channel: 'alipay' })
    await su(db, `UPDATE orders SET refunded_cents = 500 WHERE id = 'ra'`)
    reply = () => ({ alipay_trade_refund_response: { code: '10000', fund_change: 'Y', trade_no: 'ali-1' } })
    expect((await refund('ra', { args: { orderId: 'ra', cents: 1000, note: 'x' } })).status).toBe(200)
    expect(sent).toMatchObject([{ refund_amount: '10.00', out_request_no: refundNo('ra', 500) }])
    expect(await order('ra')).toMatchObject({ status: 'refunded', refunded_cents: 1500 })
  })
})

describe('不会退错', () => {
  it('没确认过（没有码、码不对）不退；页面金额与订单不符不退', async () => {
    for (const code of [undefined, '00000x']) expect((await refund('rw', { code })).status).toBe(400)
    const r = await refund('rw', { args: { orderId: 'rw', cents: 1, note: 'x' } })
    expect(r.status).toBe(409)
    expect(r.body.error).toContain('金额')
    expect(refundPort).not.toHaveBeenCalled()
    expect(sent).toEqual([])
    expect(await records()).toEqual([])
  })

  it('未支付、已退、兑换码、不存在的订单都不退', async () => {
    await addOrder('p1', { status: 'pending' })
    await addOrder('r1', { status: 'refunded' })
    await addOrder('c1', { channel: 'redeem' })
    for (const id of ['p1', 'r1', 'c1', 'none']) expect((await refund(id)).status, id).toBe(409)
    expect(sent).toEqual([])
  })

  it('没有已确认的记录，pay 拿到单号也不退；记录超过 15 分钟要重新确认', async () => {
    expect(await runRefund(rpc, 'RF_rw')).toMatchObject({ ok: false })
    reply = () => new Error('fetch failed')
    await refund('rw')
    sent = []
    await su(db, `UPDATE private.channel_refunds SET requested_at = now() - interval '16 minutes'`)
    expect(await runRefund(rpc, 'RF_rw')).toMatchObject({ ok: false })
    expect(sent).toEqual([])
  })

  it('24 小时最多 5 笔、合计 300 元；重试同一笔不占名额', async () => {
    for (let i = 1; i <= 5; i++) await addOrder(`o${i}`)
    reply = () => new Error('fetch failed')
    await refund('o1')
    reply = wx('SUCCESS')
    for (let i = 1; i <= 5; i++) expect((await refund(`o${i}`)).status, `o${i}`).toBe(200)
    expect((await refund('rw')).body.error).toContain('5 笔')
    expect((await order('rw')).status).toBe('paid')

    await su(db, `DELETE FROM private.channel_refunds`)
    await su(db, `DELETE FROM private.rate_limit_counters`)
    for (const id of ['y1', 'y2', 'y3']) await addOrder(id, { cents: 10800 })
    const year = (id: string) => refund(id, { args: { orderId: id, cents: 10800, note: 'x' } })
    expect((await year('y1')).status).toBe(200)
    expect((await year('y2')).status).toBe(200)
    expect((await year('y3')).body.error).toContain('300 元')
    await su(db, `UPDATE private.channel_refunds SET requested_at = now() - interval '25 hours'`)
    expect((await year('y3')).status).toBe(200)
  })

  it('后台操作总上限照样算', async () => {
    await su(db, `INSERT INTO audit_log (uid, action, detail) SELECT 'u1', 'admin_ban', '{"via":"online"}' FROM generate_series(1, 30)`)
    expect((await refund('rw')).body.error).toContain('30 次')
    expect(sent).toEqual([])
  })
})

describe('结果不确定', () => {
  it('渠道没回复：不登记、标为待确认、发邮件；换新操作重试用同一单号，只登记一次', async () => {
    reply = () => Object.assign(new Error('timeout'), { name: 'TimeoutError' })
    const r = await refund('rw')
    expect(r.status).toBe(409)
    expect(r.body.error).toContain('不会重复退钱')
    expect((await order('rw')).status).toBe('paid')
    expect(await daysLeft()).toBe(60)
    expect(await records()).toEqual([{ refund_no: 'RF_rw', state: 'pending' }])
    expect(notify.mock.calls[0].join()).toMatch(/没有完成[^]*rw/)
    expect((await post({ action: 'user', q: 'u1' })).body.data).toMatchObject({ refunds: [{ order_id: 'rw', cents: 1500 }] })

    reply = wx('SUCCESS')
    expect((await refund('rw')).status).toBe(200)
    expect(new Set(sent.map((x) => x.out_refund_no))).toEqual(new Set(['RF_rw']))
    expect(await audits()).toHaveLength(1)
    expect(await daysLeft()).toBe(30)
    expect((await post({ action: 'user', q: 'u1' })).body.data).toMatchObject({ refunds: [] })
  })

  it.each(['CLOSED', 'ABNORMAL', ''])('微信「%s」：没退成，不登记', async (status) => {
    reply = wx(status)
    expect((await refund('rw')).body.error).toContain('会员未变动')
    expect((await order('rw')).status).toBe('paid')
  })

  it('后台没等到 pay 的回复，但 pay 已办完：同一操作再点一次直接看到结果，不再请求渠道', async () => {
    refundPort.mockImplementationOnce(async (no) => { await runRefund(rpc, no); throw new Error('timeout') })
    const opId = newOp()
    const r = await refund('rw', { opId })
    expect(r.status).toBe(409)
    expect(r.body.error).toContain('不会重复退钱')
    const again = await refund('rw', { opId, code: undefined })
    expect(again.body.data).toMatchObject({ ok: true, detail: { cents: 1500 } })
    expect(sent).toHaveLength(1)
  })

  it('钱退了但登记失败：说清楚钱已退，重试补上登记', async () => {
    broken = 'admin_refund_finish'
    expect((await refund('rw')).body.error).toContain('钱已原路退回')
    expect((await order('rw')).status).toBe('paid')
    broken = null
    expect((await refund('rw')).status).toBe(200)
    expect(await daysLeft()).toBe(30)
  })

  it('同时提交两次：同一单号，只登记和扣天数一次', async () => {
    const [a, b] = [refund('rw'), refund('rw')]
    await Promise.all([a, b])
    expect(new Set(sent.map((x) => x.out_refund_no)).size).toBe(1)
    expect(await audits()).toHaveLength(1)
    expect(await daysLeft()).toBe(30)
  })

  it('记录写不进去就不退；读不到待确认列表时用户详情照常', async () => {
    broken = 'admin_refund_begin'
    expect((await refund('rw')).status).toBe(503)
    expect(sent).toEqual([])
    broken = 'admin_refund_pending'
    expect((await post({ action: 'user', q: 'u1' })).status).toBe(200)
  })

  it('渠道繁忙、看不懂的报错都算不确定；明确拒绝的给出原因', () => {
    for (const e of [
      Object.assign(new Error('wxpay_api_error: 系统繁忙'), { status: 500, code: 'SYSTEM_ERROR' }),
      Object.assign(new Error('alipay_refund_failed: 系统繁忙'), { code: 'ACQ.SYSTEM_ERROR' }),
      new SyntaxError('Unexpected token <'), Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
    ]) expect(explainRefundError(e)).toContain('不确定是否已退')
    expect(explainRefundError(Object.assign(new Error('wxpay_api_error: 余额不足'), { status: 403, code: 'NOT_ENOUGH' }))).toContain('余额不足')
  })
})

describe('支付宝没处理完 ≠ 拒绝', () => {
  it.each([
    [{ code: '20000', sub_code: 'isp.unknow-error', sub_msg: '服务暂不可用' }, '不确定是否已退'],
    [{ code: '20000', sub_code: 'aop.unknow-error' }, '不确定是否已退'],
    [{ code: '40004', sub_code: 'ACQ.SELLER_BALANCE_NOT_ENOUGH', sub_msg: '卖家余额不足', httpStatus: 502 }, '不确定是否已退'],
    [{ code: '40004', sub_code: 'ACQ.SELLER_BALANCE_NOT_ENOUGH', sub_msg: '卖家余额不足' }, '接口拒绝：卖家余额不足'],
  ])('%j → %s', async ({ httpStatus, ...node }: J, say) => {
    await addOrder('ra', { channel: 'alipay' })
    reply = () => ({ alipay_trade_refund_response: node, httpStatus })
    expect((await refund('ra', { args: { orderId: 'ra', cents: 1500, note: 'x' } })).body.error).toContain(say)
    expect((await order('ra')).status).toBe('paid')
  })
})

describe('等待时间', () => {
  it('最慢的支付宝退款也赶得上：渠道 < 后台等待，后台等待 + 发邮件 < 函数上限', async () => {
    const spy = vi.spyOn(AbortSignal, 'timeout')
    await addOrder('ra', { channel: 'alipay' })
    reply = (biz) => biz.method === 'alipay.trade.refund'
      ? { alipay_trade_refund_response: { code: '10000', fund_change: 'N' } }
      : { alipay_trade_fastpay_refund_query_response: { code: '10000', refund_status: 'REFUND_SUCCESS' } }
    expect((await refund('ra', { args: { orderId: 'ra', cents: 1500, note: 'x' } })).status).toBe(200)
    const channel = spy.mock.calls.reduce((s, [ms]) => s + ms, 0)
    expect(spy).toHaveBeenCalledTimes(2)
    const wait = Number(/AbortSignal\.timeout\((\d+)\)/.exec(readFileSync(resolve('cloudbase/functions/admin-console/index.js'), 'utf8'))![1])
    const limit = Number(/'admin-console': \{ timeout: (\d+)/.exec(readFileSync(resolve('scripts/deploy-cloudbase-fn.mjs'), 'utf8'))![1]) * 1000
    const mail = Number((notify.mock.calls[0] as unknown[])[2])
    expect(mail).toBeGreaterThan(0)
    // 各留几秒给冷启动和数据库
    expect(channel + 4000).toBeLessThanOrEqual(wait)
    expect(wait + mail + 4000).toBeLessThanOrEqual(limit)
  })
})

describe('退款遗留提醒', () => {
  const alerts = () => rpc('list_refund_alerts') as Promise<J[]>
  const send = () => sendAlerts({ rpc, notify }, ORIGIN)
  const age = (t: string) => su(db, `UPDATE private.channel_refunds SET requested_at = now() - $1::interval`, [t])
  beforeEach(() => su(db, `DELETE FROM private.billing_alerts_sent`))

  it('半小时没确认才提醒，一次；重新发起后又卡住再提醒；确认后不再提醒', async () => {
    reply = () => new Error('timeout')
    await refund('rw')
    expect(await alerts()).toEqual([])
    await age('31 minutes')
    expect((await rpc('billing_job')).alerts).toBe(1)
    notify.mockClear()
    expect(await send()).toBe(1)
    expect(notify.mock.calls[0].join()).toMatch(/1 笔退款需要处理[^]*还没确认结果[^]*15\.00 元[^]*rw[^]*RF_rw/)
    expect(await send()).toBe(0)

    await refund('rw')
    await su(db, `UPDATE private.billing_alerts_sent SET sent_at = now() - interval '2 hours'`)
    await age('31 minutes')
    expect(await alerts()).toHaveLength(1)
    reply = wx('SUCCESS')
    expect((await refund('rw')).status).toBe(200)
    await age('31 minutes')
    expect(await alerts()).toEqual([])
  })

  it('微信受理后又没退成：说明会员已扣，微信重复推送只提醒一次；别的订单号忽略', async () => {
    reply = wx('PROCESSING')
    expect((await refund('rw')).status).toBe(200)
    const fail = (id: string) => rpc('record_refund_failure', { p_order_id: id, p_refund_no: 'RF_rw', p_status: 'ABNORMAL', p_cents: 1500 })
    await fail('none')
    expect(await alerts()).toEqual([])
    await fail('rw')
    notify.mockClear()
    expect(await send()).toBe(1)
    expect(notify.mock.calls[0].join()).toMatch(/钱没到用户手里，但会员已按退款处理[^]*15\.00 元（微信）[^]*RF_rw/)
    await fail('rw')
    expect(await send()).toBe(0)
    // 退款留痕还在，会员不自动改
    expect((await order('rw')).refund).toMatchObject({ out_refund_no: 'RF_rw' })
    expect(await daysLeft()).toBe(30)
  })
})

describe('待确认期间的人工登记', () => {
  const register = (cents: number) => refund('rw', { op: 'refund', args: { orderId: 'rw', cents, note: '商户后台退的' } })
  it('不许登记另一个金额，渠道退成后仍能登记上；全额登记和 24 小时后不拦', async () => {
    reply = () => new Error('timeout')
    await refund('rw')
    const r = await register(500)
    expect(r.status).toBe(409)
    expect(r.body.error).toContain('还没确认结果')
    expect((await order('rw')).refunded_cents ?? 0).toBe(0)
    reply = wx('SUCCESS')
    expect((await refund('rw')).status).toBe(200)

    await addOrder('o2')
    reply = () => new Error('timeout')
    await refund('o2')
    expect((await refund('o2', { op: 'refund', args: { orderId: 'o2', cents: 1500, note: 'x' } })).status).toBe(200)

    await addOrder('o3')
    await refund('o3')
    await su(db, `UPDATE private.channel_refunds SET requested_at = now() - interval '25 hours' WHERE order_id = 'o3'`)
    expect((await refund('o3', { op: 'refund', args: { orderId: 'o3', cents: 500, note: 'x' } })).status).toBe(200)
  })
})

describe('权限与页面', () => {
  it('普通用户执行不了、也读不到记录表', async () => {
    for (const sig of ['admin_refund_begin(text,text,integer,text)', 'admin_refund_target(text)', 'admin_refund_finish(text,text)', 'admin_refund_pending(text)']) {
      const [r] = await su<J>(db, `SELECT has_function_privilege('anon', 'public.${sig}', 'EXECUTE') AS a, has_function_privilege('authenticated', 'public.${sig}', 'EXECUTE') AS b,
        has_function_privilege('service_role', 'public.${sig}', 'EXECUTE') AS c`)
      expect(r, sig).toEqual({ a: false, b: false, c: true })
    }
    expect((await su<J>(db, `SELECT has_table_privilege('authenticated', 'private.channel_refunds', 'SELECT') AS a`))[0].a).toBe(false)
  })

  it('pay 的内部入口按退款单号验签；密钥不进后台函数', () => {
    const read = (f: string) => readFileSync(resolve(f), 'utf8')
    expect(read('cloudbase/functions/pay/index.js')).toMatch(/verifyInternal\(API_KEY, `refund:\$\{refundNo\}`/)
    expect(read('cloudbase/functions/admin-console/index.js')).toMatch(/signInternal\(API_KEY, `refund:\$\{refundNo\}`/)
    expect(read('cloudbase/functions/admin-console/index.js')).not.toMatch(/WXPAY_|ALIPAY_/)
  })
})
