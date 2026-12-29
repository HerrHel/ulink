/**
 * 计费契约：下单 → 回调结算 → 退款 / 兑换码，全部以 service_role 调用（与云函数一致），
 * 并验证这些 RPC 对 authenticated / anon 不可达。
 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, openDb, rpc, run, su } from './harness'

let db: PGlite
const U = 'payer-u'
type J = Record<string, unknown>

const svc = (call: string, params: unknown[] = []) => rpc<J>(db, 'service_role', null, call, params)
const ent = async (uid: string) => (await su<J>(db, `SELECT * FROM entitlements WHERE user_id = $1`, [uid]))[0]
const order = async (id: string) => (await su<J>(db, `SELECT * FROM orders WHERE id = $1`, [id]))[0]

beforeAll(async () => {
  db = await openDb()
  await makeUser(db, U)
})
afterAll(async () => { await db?.close() })

describe('RPC 可达性', () => {
  const SERVICE_ONLY = [
    `create_payment_order('${U}', 'plus_monthly', 'wechat', 30)`,
    `settle_paid_order('x', 'wechat', 'c', 1, '{}')`,
    `mark_order_refunded('x', 1, '{}')`,
    `fail_payment_order('x', 'r')`,
    `attach_pay_payload('x', '{}', NULL)`,
    `get_payment_order('x', '${U}')`,
    `redeem_code('CODE', '${U}')`,
    `find_reusable_order('${U}', 'plus_monthly', 'wechat', false)`,
    `list_reconcile_orders(1)`,
    `record_order_check('x', 'NOTPAY', true)`,
    `list_billing_alerts()`,
    `list_closed_alerts()`,
    `list_refund_alerts()`,
    `record_refund_failure('x', 'r', 'CLOSED', 1)`,
    `closed_account_deletable('${U}')`,
    `mark_billing_alerts('[]')`,
    `billing_job(true)`,
    `resolve_entitlement('${U}')`,
    `reserve_quota('${U}', 'ai.tokens.monthly', 1, '2026-12', 'r')`,
    `settle_quota('r', 1, '2026-12')`,
    `record_usage('${U}', 'm', 1, 'r', '2026-12')`,
    `consume_ai_access('${U}')`,
    `refund_ai_trial('${U}')`,
    `consume_daily_feature_quota('${U}', 'linkcheck.daily', 'x')`,
    `refund_daily_feature_quota('${U}', 'linkcheck.daily')`,
    `refund_daily_feature_quota('${U}', 'linkcheck.daily', '2026-12-31', '2026-12')`,
    `register_deep_quota_job('${U}', 'job', 'k')`,
    `refund_deep_quota_job('${U}', 'job')`,
    `_quota_now()`,
    `consume_rate_limit('k', 1, 60)`,
    `purge_user_data('${U}')`,
    `fn_dump_all_tables()`,
    `fn_create_db_backup(30)`,
    `cleanup_expired_data(365, 0)`,
    `set_share_password('g', '${U}', 'h')`,
    `fn_audit_write('x', '${U}', NULL, NULL, NULL, NULL)`,
  ]
  it.each(SERVICE_ONLY)('authenticated 调不到 %s', async (call) => {
    const r = await run(db, 'authenticated', U, `SELECT ${call}`)
    expect(r.error?.code).toBe('42501')
  })
  it.each(SERVICE_ONLY)('anon 调不到 %s', async (call) => {
    const r = await run(db, 'anon', null, `SELECT ${call}`)
    expect(r.error?.code).toBe('42501')
  })
})

describe('下单与结算', () => {
  it('价格只取服务端 plans；免费档 / 停用档 / 非法渠道 / 非法 TTL 拒单', async () => {
    const o = await svc(`create_payment_order($1, 'plus_monthly', 'wechat', 30)`, [U])
    const [plan] = await su<{ price_cents: number }>(db, `SELECT price_cents FROM plans WHERE id = 'plus_monthly'`)
    expect(o.ok).toBe(true)
    expect(o.amount_cents).toBe(plan.price_cents)
    expect((await svc(`create_payment_order($1, 'free', 'wechat', 30)`, [U])).reason).toBe('plan_not_payable')
    expect((await svc(`create_payment_order($1, 'plus_monthly', 'stripe', 30)`, [U])).reason).toBe('unsupported_channel')
    expect((await svc(`create_payment_order($1, 'plus_monthly', 'wechat', 1)`, [U])).reason).toBe('invalid_ttl')
    expect((await svc(`create_payment_order($1, 'nope', 'alipay', 30)`, [U])).reason).toBe('plan_not_found')
  })

  it('被封账号不能下单', async () => {
    await makeUser(db, 'banned-payer')
    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ('banned-payer', now() + interval '1 day')`)
    const r = await run(db, 'service_role', null, `SELECT create_payment_order('banned-payer', 'plus_monthly', 'wechat', 30)`)
    expect(r.error?.message).toMatch(/account_banned_until/)
  })

  it('金额 / 渠道不符拒绝结算；正确回调发货且幂等', async () => {
    const o = await svc(`create_payment_order($1, 'plus_monthly', 'alipay', 30)`, [U])
    const id = o.order_id as string
    const cents = o.amount_cents as number
    expect((await svc(`settle_paid_order($1, 'wechat', 'c1', $2, '{}')`, [id, cents])).reason).toBe('channel_mismatch')
    expect((await svc(`settle_paid_order($1, 'alipay', 'c1', $2, '{}')`, [id, cents - 1])).reason).toBe('amount_mismatch')
    expect((await svc(`settle_paid_order($1, 'alipay', 'c1', NULL, '{}')`, [id])).reason).toBe('amount_mismatch')
    const s = await svc(`settle_paid_order($1, 'alipay', 'c1', $2, '{}')`, [id, cents])
    expect(s.ok).toBe(true)
    const e1 = await ent(U)
    expect(e1.status).toBe('active')
    const again = await svc(`settle_paid_order($1, 'alipay', 'c1', $2, '{}')`, [id, cents])
    expect(again.reason).toBe('not_pending')
    expect((await ent(U)).expires_at).toEqual(e1.expires_at)
  })

  it('续费在剩余有效期上叠加，不吞掉未用完的天数', async () => {
    const before = new Date((await ent(U)).expires_at as string).getTime()
    const o = await svc(`create_payment_order($1, 'plus_monthly', 'wechat', 30)`, [U])
    await svc(`settle_paid_order($1, 'wechat', 'c2', $2, '{}')`, [o.order_id, o.amount_cents])
    const after = new Date((await ent(U)).expires_at as string).getTime()
    expect(Math.round((after - before) / 86400000)).toBe(30)
  })

  it('超时关单后渠道确认到账仍可结算（late_settle 留痕）', async () => {
    const o = await svc(`create_payment_order($1, 'plus_monthly', 'wechat', 30)`, [U])
    await svc(`fail_payment_order($1, 'timeout')`, [o.order_id])
    const s = await svc(`settle_paid_order($1, 'wechat', 'c3', $2, '{}')`, [o.order_id, o.amount_cents])
    expect(s.ok).toBe(true)
    const row = await order(o.order_id as string)
    expect((row.raw_callback as J).late_settle).toBe(true)
  })

  it('cleanup_expired_data 把过期 pending 订单置 failed，之后的迟到回调仍能履约', async () => {
    const o = await svc(`create_payment_order($1, 'plus_monthly', 'wechat', 30)`, [U])
    await su(db, `UPDATE orders SET expires_at = now() - interval '1 minute' WHERE id = $1`, [o.order_id])
    await svc(`cleanup_expired_data(365, 0)`)
    expect((await order(o.order_id as string)).status).toBe('failed')
    expect((await svc(`settle_paid_order($1, 'wechat', 'c4', $2, '{}')`, [o.order_id, o.amount_cents])).ok).toBe(true)
  })

  it('已注销用户的订单不发货（user_gone），交人工退款', async () => {
    await makeUser(db, 'gone-u')
    const o = await svc(`create_payment_order('gone-u', 'plus_monthly', 'wechat', 30)`)
    await svc(`purge_user_data('gone-u')`)
    const s = await svc(`settle_paid_order($1, 'wechat', 'c5', $2, '{}')`, [o.order_id, o.amount_cents])
    expect(s.reason).toBe('user_gone')
    expect(await su(db, `SELECT 1 FROM entitlements WHERE user_id LIKE 'deleted:%'`)).toEqual([])
  })

  it('get_payment_order 只给订单主人看（NULL 不放行）', async () => {
    const o = await svc(`create_payment_order($1, 'plus_monthly', 'wechat', 30)`, [U])
    expect((await svc(`get_payment_order($1, $2)`, [o.order_id, U])).ok).toBe(true)
    expect((await svc(`get_payment_order($1, 'someone-else')`, [o.order_id])).ok).toBe(false)
    expect((await svc(`get_payment_order($1, NULL)`, [o.order_id])).ok).toBe(false)
  })
})

describe('退款', () => {
  // [F-01] 20261031000003 把 v_downgraded 声明成 boolean 却写入 ROW_COUNT，RETURN 里又做
  // `v_downgraded > 0`（boolean > integer）→ 只要通过校验走到 RETURN 就 42883 回滚。
  // 20261201000002 修复；下面的用例覆盖部分退款 / 超额 / 全额降级全链路。
  it('[F-01] 校验失败的退款请求能正常返回原因（不走到出错的 RETURN）', async () => {
    expect((await svc(`mark_order_refunded('no-such-order', 1, '{}')`)).reason).toBe('order_not_found')
  })

  it('[F-01] 部分退款不降级；累计超额拒绝；全额退款降级权益', async () => {
    await makeUser(db, 'refund-u')
    const o = await svc(`create_payment_order('refund-u', 'plus_monthly', 'wechat', 30)`)
    const id = o.order_id as string
    const cents = o.amount_cents as number
    await svc(`settle_paid_order($1, 'wechat', 'r1', $2, '{}')`, [id, cents])
    const p = await svc(`mark_order_refunded($1, $2, '{}')`, [id, 100])
    expect(p.full_refund).toBe(false)
    expect((await ent('refund-u')).status).toBe('active')
    expect((await svc(`mark_order_refunded($1, $2, '{}')`, [id, cents])).reason).toBe('refund_exceeds_order')
    expect((await svc(`mark_order_refunded($1, 0, '{}')`, [id])).reason).toBe('invalid_refund_amount')
    const f = await svc(`mark_order_refunded($1, $2, '{}')`, [id, cents - 100])
    expect(f.full_refund).toBe(true)
    expect((await ent('refund-u')).status).toBe('refunded')
    // expires_at 被置为 now()，resolve_entitlement 对过期行优先报 expired；两者都回落免费档
    const resolved = await svc(`resolve_entitlement('refund-u')`)
    expect(['refunded', 'expired']).toContain(resolved.status)
    expect(await svc(`_is_paid_entitlement($1::jsonb)`, [JSON.stringify(resolved)])).toBe(false)
  })

  // [F-15] 2026-12-23 起按单扣减（20261223000001）：只扣退掉那笔的套餐天数
  const buy = async (uid: string, plan: string, daysAgo = 0) => {
    const o = await svc(`create_payment_order($1, $2, 'wechat', 30)`, [uid, plan])
    await svc(`settle_paid_order($1, 'wechat', $1, $2, '{}')`, [o.order_id, o.amount_cents])
    if (daysAgo) await su(db, `UPDATE orders SET paid_at = now() - make_interval(days => $2::int) WHERE id = $1`, [o.order_id, daysAgo])
    return o
  }
  const refund = (o: J) => svc(`mark_order_refunded($1, $2, '{}')`, [o.order_id, o.amount_cents])
  const setLeft = (uid: string, days: number) =>
    su(db, `UPDATE entitlements SET expires_at = now() + make_interval(days => $2::int) WHERE user_id = $1`, [uid, days])
  const left = async (uid: string) => {
    const [r] = await su(db, `SELECT round(extract(epoch FROM expires_at - now()) / 86400)::int AS d FROM entitlements WHERE user_id = $1`, [uid])
    return (r as { d: number }).d
  }

  it('[F-15] 月付 + 年付退月付：只扣 30 天，年付保留', async () => {
    await makeUser(db, 'refund-v')
    const o1 = await buy('refund-v', 'plus_monthly', 5)
    await buy('refund-v', 'plus_yearly', 5)
    await setLeft('refund-v', 390)
    const r = await refund(o1)
    expect(r).toMatchObject({ ok: true, full_refund: true, downgraded: false, deducted_days: 30 })
    expect(await ent('refund-v')).toMatchObject({ status: 'active', plan_id: 'plus_yearly' })
    expect(await left('refund-v')).toBe(360)
  })

  it('[F-15] 退年付留月付：套餐改回月付；再退月付才终止；重复登记被拒', async () => {
    await makeUser(db, 'refund-w')
    const m = await buy('refund-w', 'plus_monthly', 5)
    const y = await buy('refund-w', 'plus_yearly', 5)
    await setLeft('refund-w', 390)
    await refund(y)
    expect(await ent('refund-w')).toMatchObject({ status: 'active', plan_id: 'plus_monthly' })
    expect(await left('refund-w')).toBe(25)
    expect((await refund(y)).reason).toBe('not_paid')
    expect(await left('refund-w')).toBe(25)
    expect(await refund(m)).toMatchObject({ downgraded: true })
    expect((await ent('refund-w')).status).toBe('refunded')
    expect(await left('refund-w')).toBe(0)
  })

  it('[F-15] 兑换码与人工延长的时长保留', async () => {
    await makeUser(db, 'refund-x')
    const o = await buy('refund-x', 'plus_monthly')
    await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key)
                  VALUES (gen_random_uuid()::text, 'unassigned', 'plus_monthly', 0, 'redeem', 'pending', 'KEEP-0001')`)
    await svc(`redeem_code('KEEP-0001', 'refund-x')`)
    await setLeft('refund-x', 70) // 30 订单 + 30 兑换 + 10 人工延长
    expect(await refund(o)).toMatchObject({ downgraded: false, deducted_days: 30 })
    expect(await left('refund-x')).toBe(40)
  })

  it('[F-15] 中断后重新购买：退旧订单不扣新会员，退新订单照常终止', async () => {
    await makeUser(db, 'refund-y')
    const old = await buy('refund-y', 'plus_monthly', 100)
    const cur = await buy('refund-y', 'plus_monthly', 10)
    await setLeft('refund-y', 20)
    expect(await refund(old)).toMatchObject({ full_refund: true, downgraded: false, deducted_days: 0 })
    expect(await left('refund-y')).toBe(20)
    expect(await refund(cur)).toMatchObject({ downgraded: true, deducted_days: 30 })
  })

  it('后台延长接上的不算中断：买单 1 → 延长 → 买单 2，退单 1 照常扣；没接上的仍不扣', async () => {
    const grant = (uid: string, days: number, daysAgo: number) => su(db, `INSERT INTO audit_log (uid, action, created_at, detail)
      VALUES ($1, 'admin_grant', now() - make_interval(days => $2::int), jsonb_build_object('days', $3::int))`, [uid, daysAgo, days])
    await makeUser(db, 'refund-g')
    const g = await buy('refund-g', 'plus_monthly', 50)
    await grant('refund-g', 30, 40)
    await buy('refund-g', 'plus_monthly', 5)
    await setLeft('refund-g', 40)
    expect(await refund(g)).toMatchObject({ downgraded: false, deducted_days: 30 })
    expect(await left('refund-g')).toBe(10)

    await makeUser(db, 'refund-h')
    const h = await buy('refund-h', 'plus_monthly', 100)
    await grant('refund-h', 7, 90)
    await buy('refund-h', 'plus_monthly', 5)
    await setLeft('refund-h', 25)
    expect(await refund(h)).toMatchObject({ downgraded: false, deducted_days: 0 })
    expect(await left('refund-h')).toBe(25)
  })

  it('[F-15] 永久会员不受退款影响；分次退满时只扣一次', async () => {
    await makeUser(db, 'refund-z'); await makeUser(db, 'refund-p')
    const perm = await buy('refund-z', 'plus_monthly')
    await su(db, `UPDATE entitlements SET expires_at = NULL WHERE user_id = 'refund-z'`)
    expect(await refund(perm)).toMatchObject({ ok: true, downgraded: false, deducted_days: 0 })
    expect(await ent('refund-z')).toMatchObject({ status: 'active', expires_at: null })

    const o = await buy('refund-p', 'plus_monthly')
    await buy('refund-p', 'plus_monthly')
    expect((await svc(`mark_order_refunded($1, 100, '{}')`, [o.order_id])).deducted_days).toBe(0)
    expect(await left('refund-p')).toBe(60)
    expect((await svc(`mark_order_refunded($1, $2, '{}')`, [o.order_id, (o.amount_cents as number) - 100])).deducted_days).toBe(30)
    expect(await left('refund-p')).toBe(30)
  })
})

describe('兑换码', () => {
  async function code(c: string, expires: string | null = null) {
    await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, expires_at)
                  VALUES (gen_random_uuid()::text, 'unassigned', 'plus_monthly', 0, 'redeem', 'pending', $1, $2::timestamptz)`, [c, expires])
  }

  it('大小写 / 空白归一，核销一次后不可再用（含他人）', async () => {
    await makeUser(db, 'r1'); await makeUser(db, 'r2')
    await code('ABCD-0001')
    expect((await svc(`redeem_code('  abcd-0001 ', 'r1')`)).ok).toBe(true)
    expect((await svc(`redeem_code('ABCD-0001', 'r1')`)).reason).toBe('already_used')
    expect((await svc(`redeem_code('ABCD-0001', 'r2')`)).reason).toBe('already_used')
    expect((await ent('r1')).source).toBe('redeem')
  })

  it('封禁账号不能兑换且不消耗兑换码；解封或到期后可用', async () => {
    await makeUser(db, 'r-ban')
    await code('BAN-0001')
    const ban = (until: string | null) => su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ('r-ban', $1::timestamptz)
      ON CONFLICT (user_id) DO UPDATE SET banned_until = EXCLUDED.banned_until`, [until])
    await ban(new Date(Date.now() + 86400000).toISOString())
    expect(await svc(`redeem_code('BAN-0001', 'r-ban')`)).toEqual({ ok: false, reason: 'banned' })
    expect(await su(db, `SELECT status FROM orders WHERE idempotency_key = 'BAN-0001'`)).toEqual([{ status: 'pending' }])
    expect((await ent('r-ban'))?.source).not.toBe('redeem')
    await ban(new Date(Date.now() - 1000).toISOString())
    expect((await svc(`redeem_code('BAN-0001', 'r-ban')`)).ok).toBe(true)
  })

  it('过期码拒绝；支付订单号不能当兑换码用', async () => {
    await code('EXP-0001', new Date(Date.now() - 60000).toISOString())
    expect((await svc(`redeem_code('EXP-0001', 'r2')`)).reason).toBe('expired')
    const o = await svc(`create_payment_order($1, 'plus_monthly', 'wechat', 30)`, [U])
    expect((await svc(`redeem_code($1, 'r2')`, [String(o.order_id).toUpperCase()])).reason).toBe('not_found')
  })
})

describe('永久会员', () => {
  const makePermanent = async (uid: string) => {
    await makeUser(db, uid)
    await su(db, `INSERT INTO entitlements (user_id, plan_id, status, source, expires_at) VALUES ($1, 'plus_yearly', 'active', 'manual', NULL)
                  ON CONFLICT (user_id) DO UPDATE SET plan_id = 'plus_yearly', status = 'active', source = 'manual', expires_at = NULL`, [uid])
  }

  it('下单与兑换都拒绝，兑换码不消耗', async () => {
    await makePermanent('perm-1')
    expect(await svc(`create_payment_order('perm-1', 'plus_monthly', 'wechat', 30)`)).toMatchObject({ ok: false, reason: 'already_permanent' })
    await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key) VALUES ('perm-code', 'unredeemed', 'plus_monthly', 0, 'redeem', 'pending', 'PERM-CODE')`)
    expect(await svc(`redeem_code('perm-code', 'perm-1')`)).toMatchObject({ ok: false, reason: 'already_permanent' })
    expect((await order('perm-code')).status).toBe('pending')
    expect((await ent('perm-1')).expires_at).toBeNull()
    await makeUser(db, 'perm-friend')
    expect(await svc(`redeem_code('perm-code', 'perm-friend')`)).toMatchObject({ ok: true })
  })

  it('成为永久会员前下的单又付了款：保持永久，并记为待人工退款', async () => {
    await makeUser(db, 'perm-2')
    const o = await svc(`create_payment_order('perm-2', 'plus_monthly', 'wechat', 30)`)
    await makePermanent('perm-2')
    expect(await svc(`settle_paid_order($1, 'wechat', 'tx-p2', 1500, '{}')`, [o.order_id])).toMatchObject({ ok: true, already_permanent: true })
    expect(await ent('perm-2')).toMatchObject({ plan_id: 'plus_yearly', expires_at: null })
    expect(await order(o.order_id as string)).toMatchObject({ status: 'paid', raw_callback: { unfulfilled: { reason: 'already_permanent', paid_cents: 1500 } } })
  })
})

describe('收了钱却没法发货：订单上留痕', () => {
  const unfulfilled = async (id: unknown) => ((await order(id as string)).raw_callback as J | null)?.unfulfilled as J | undefined

  it('账号已注销、金额不符都会记录；重复通知只记第一次', async () => {
    await makeUser(db, 'gone-1')
    const o = await svc(`create_payment_order('gone-1', 'plus_monthly', 'alipay', 30)`)
    await svc(`settle_paid_order($1, 'alipay', 'tx-g', 1, '{}')`, [o.order_id])
    expect(await unfulfilled(o.order_id)).toMatchObject({ reason: 'amount_mismatch', paid_cents: 1 })
    await svc(`purge_user_data('gone-1')`)
    expect(await svc(`settle_paid_order($1, 'alipay', 'tx-g', 1500, '{}')`, [o.order_id])).toMatchObject({ ok: false, reason: 'user_gone' })
    const first = await unfulfilled(o.order_id)
    expect(first).toMatchObject({ reason: 'user_gone', channel_order_id: 'tx-g', paid_cents: 1500 })
    await svc(`settle_paid_order($1, 'alipay', 'tx-g', 1500, '{}')`, [o.order_id])
    expect(await unfulfilled(o.order_id)).toEqual(first)
  })

  it('已退款订单：同一笔的重复通知不算，另一笔到账才记录；正常发货不留记录', async () => {
    await makeUser(db, 'ref-1')
    const o = await svc(`create_payment_order('ref-1', 'plus_monthly', 'wechat', 30)`)
    await svc(`settle_paid_order($1, 'wechat', 'tx-1', 1500, '{}')`, [o.order_id])
    expect(await unfulfilled(o.order_id)).toBeUndefined()
    await svc(`mark_order_refunded($1, 1500, '{}')`, [o.order_id])
    await svc(`settle_paid_order($1, 'wechat', 'tx-1', 1500, '{}')`, [o.order_id])
    expect(await unfulfilled(o.order_id)).toBeUndefined()
    await svc(`settle_paid_order($1, 'wechat', 'tx-2', 1500, '{}')`, [o.order_id])
    expect(await unfulfilled(o.order_id)).toMatchObject({ reason: 'refunded', channel_order_id: 'tx-2' })
  })
})

describe('复用未付订单', () => {
  const find = (uid: string, ch = 'wechat', mobile = false) => svc(`find_reusable_order($1, 'plus_monthly', $2, $3)`, [uid, ch, mobile])
  const place = async (uid: string, ch = 'wechat', mobile = false) => {
    await makeUser(db, uid)
    const o = await svc(`create_payment_order($1, 'plus_monthly', $2, 30)`, [uid, ch])
    await svc(`attach_pay_payload($1, $2::jsonb, NULL)`, [o.order_id, JSON.stringify({ qrCode: 'code', payUrl: null, channel: ch, mobile })])
    return o.order_id
  }

  it('条件没变就复用；快过期、改价、下架、封禁、成为永久会员都不复用', async () => {
    const id = await place('re-1')
    expect(await find('re-1')).toMatchObject({ ok: true, order_id: id, amount_cents: 1500, qr_code: 'code' })
    expect(await find('re-other')).toEqual({ ok: false })

    await su(db, `UPDATE plans SET price_cents = 1800 WHERE id = 'plus_monthly'`)
    expect(await find('re-1')).toEqual({ ok: false })
    await su(db, `UPDATE plans SET price_cents = 1500, active = false WHERE id = 'plus_monthly'`)
    expect(await find('re-1')).toEqual({ ok: false })
    await su(db, `UPDATE plans SET active = true WHERE id = 'plus_monthly'`)
    expect(await find('re-1')).toMatchObject({ ok: true })

    await su(db, `UPDATE orders SET expires_at = now() + interval '2 minutes' WHERE id = $1`, [id])
    expect(await find('re-1')).toEqual({ ok: false })
    await su(db, `UPDATE orders SET expires_at = now() + interval '20 minutes' WHERE id = $1`, [id])

    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ('re-1', now() + interval '1 day') ON CONFLICT (user_id) DO UPDATE SET banned_until = EXCLUDED.banned_until`)
    const banned = await run(db, 'service_role', null, `SELECT find_reusable_order('re-1', 'plus_monthly', 'wechat', false)`)
    expect(banned.error?.message).toContain('account_banned_until_')
    await su(db, `UPDATE user_security SET banned_until = NULL WHERE user_id = 're-1'`)

    await su(db, `INSERT INTO entitlements (user_id, plan_id, status, expires_at) VALUES ('re-1', 'plus_yearly', 'active', NULL)`)
    expect(await find('re-1')).toEqual({ ok: false })
  })

  it('支付宝电脑端与手机端链接不通用；旧订单没有设备记录也不复用；微信不分设备', async () => {
    const id = await place('re-2', 'alipay', false)
    expect(await find('re-2', 'alipay', false)).toMatchObject({ ok: true })
    expect(await find('re-2', 'alipay', true)).toEqual({ ok: false })
    await su(db, `UPDATE orders SET pay_payload = pay_payload - 'mobile' WHERE id = $1`, [id])
    expect(await find('re-2', 'alipay', false)).toEqual({ ok: false })
    await place('re-3', 'wechat', false)
    expect(await find('re-3', 'wechat', true)).toMatchObject({ ok: true })
  })
})
