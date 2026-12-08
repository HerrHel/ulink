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

  // 已知简化语义（docs/legal/PENDING.md「退款后权益降级」）：全额退任一笔即终止整个权益
  it.fails('[F-15] 退掉一笔旧订单不应终止由另一笔订单续上的权益', async () => {
    await makeUser(db, 'refund-v')
    const o1 = await svc(`create_payment_order('refund-v', 'plus_monthly', 'wechat', 30)`)
    await svc(`settle_paid_order($1, 'wechat', 'v1', $2, '{}')`, [o1.order_id, o1.amount_cents])
    const o2 = await svc(`create_payment_order('refund-v', 'plus_yearly', 'wechat', 30)`)
    await svc(`settle_paid_order($1, 'wechat', 'v2', $2, '{}')`, [o2.order_id, o2.amount_cents])
    await svc(`mark_order_refunded($1, $2, '{}')`, [o1.order_id, o1.amount_cents])
    // 年付订单仍有效：权益应保留（最多扣掉月付那 30 天）
    expect((await ent('refund-v')).status).toBe('active')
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

  it('过期码拒绝；支付订单号不能当兑换码用', async () => {
    await code('EXP-0001', new Date(Date.now() - 60000).toISOString())
    expect((await svc(`redeem_code('EXP-0001', 'r2')`)).reason).toBe('expired')
    const o = await svc(`create_payment_order($1, 'plus_monthly', 'wechat', 30)`, [U])
    expect((await svc(`redeem_code($1, 'r2')`, [String(o.order_id).toUpperCase()])).reason).toBe('not_found')
  })
})
