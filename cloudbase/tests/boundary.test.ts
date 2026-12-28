/**
 * 零点 / 月末边界契约（2026-12-08 HTTP 入口层审计，DB_AUDIT §局限「now() 不可伪造」的补完）。
 *
 * 做法：额度日历统一取 public._quota_now()（20261208000001，生产恒等于 now()），本文件在快照副本里把它
 * 替换成固定时刻，模拟「23:59:59 扣、00:00:01 退」「月末最后一秒预扣、次月第一秒结算」。
 * consume_rate_limit 的窗口、权益到期仍用真实 now()——它们与日历键无关，不受影响。
 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, openDb, rpc, su } from './harness'

let db: PGlite
type J = Record<string, unknown>
const svc = <T = J>(call: string, params: unknown[] = []) => rpc<T>(db, 'service_role', null, call, params)

/** 把额度时钟拨到指定 UTC 时刻（仅测试副本；生产函数体是 SELECT now()） */
async function setClock(iso: string) {
  await su(db, `CREATE OR REPLACE FUNCTION public._quota_now() RETURNS timestamptz LANGUAGE sql STABLE
                AS $$ SELECT '${iso}'::timestamptz $$`)
}
async function realClock() {
  await su(db, `CREATE OR REPLACE FUNCTION public._quota_now() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT now() $$`)
}
async function pro(uid: string) {
  await makeUser(db, uid)
  await su(db, `INSERT INTO entitlements (user_id, plan_id, status, expires_at) VALUES ($1, 'plus_monthly', 'active', now() + interval '30 days')
                ON CONFLICT (user_id) DO UPDATE SET plan_id = 'plus_monthly', status = 'active', expires_at = now() + interval '30 days'`, [uid])
}
async function counter(key: string): Promise<number | null> {
  const rows = await su<{ count: number }>(db, `SELECT count FROM private.rate_limit_counters WHERE key = $1`, [key])
  return rows.length ? rows[0].count : null
}
async function setTz(uid: string, tz: string) {
  await su(db, `INSERT INTO user_quota_tz (user_id, tz) VALUES ($1, $2)
                ON CONFLICT (user_id) DO UPDATE SET tz = $2, pending_tz = NULL, pending_effective_at = NULL`, [uid, tz])
}

beforeAll(async () => { db = await openDb() })
afterEach(async () => { await realClock() })
afterAll(async () => { await db?.close() })

describe('生产形态', () => {
  it('_quota_now() 生产定义就是 now()，且对 API 角色不可调用', async () => {
    const [r] = await su<{ same: boolean; anon: boolean; auth: boolean }>(db, `
      SELECT public._quota_now() = now() AS same,
             has_function_privilege('anon', 'public._quota_now()', 'EXECUTE') AS anon,
             has_function_privilege('authenticated', 'public._quota_now()', 'EXECUTE') AS auth`)
    expect(r).toEqual({ same: true, anon: false, auth: false })
  })
})

describe('每日 / 每月功能额度：扣在哪天就退回哪天', () => {
  // 北京时间 2026-12-31 23:59:59.5 → 2027-01-01 00:00:01（同时跨日、跨月、跨年）
  const BEFORE = '2026-12-31T15:59:59.5Z'
  const AFTER = '2026-12-31T16:00:01Z'

  it('扣减和默认退还只读取一次日期，月份不会取自另一次时钟读取', async () => {
    await pro('single-date')
    await setClock(BEFORE)
    const [{ def }] = await su<{ def: string }>(db,
      "SELECT pg_get_functiondef('public._quota_month(text)'::regprocedure) AS def")
    try {
      await su(db, "CREATE OR REPLACE FUNCTION public._quota_month(p_uid text) RETURNS text LANGUAGE sql STABLE SECURITY DEFINER SET search_path=public AS $test$ SELECT '2027-01'::text $test$")
      expect(await svc("consume_daily_feature_quota('single-date','ai.requests.daily','x')"))
        .toMatchObject({ ok:true, day:'2026-12-31', month:'2026-12' })
      expect(await svc("refund_daily_feature_quota('single-date','ai.requests.daily')")).toBe(true)
      expect(await counter('feature:ai.requests.monthly:single-date:2026-12')).toBe(0)
    } finally { await su(db,def) }
  })

  it('consume 返回扣减所用的 day / month', async () => {
    await pro('b1')
    await setClock(BEFORE)
    const r = await svc(`consume_daily_feature_quota('b1', 'ai.requests.daily', 'x')`)
    expect(r).toMatchObject({ ok: true, day: '2026-12-31', month: '2026-12' })
  })

  it('跨零点退还：带 day / month 精确退回昨天与上月，今天的计数不受影响', async () => {
    await pro('b2')
    await setClock(BEFORE)
    const c = await svc(`consume_daily_feature_quota('b2', 'ai.requests.daily', 'x')`)
    await setClock(AFTER)
    await svc(`consume_daily_feature_quota('b2', 'ai.requests.daily', 'x')`) // 新一天的正常请求
    expect(await svc(`refund_daily_feature_quota('b2', 'ai.requests.daily', $1, $2)`, [c.day, c.month])).toBe(true)
    expect(await counter('feature:ai.requests.daily:b2:2026-12-31')).toBe(0)
    expect(await counter('feature:ai.requests.monthly:b2:2026-12')).toBe(0)
    expect(await counter('feature:ai.requests.daily:b2:2027-01-01')).toBe(1)
    expect(await counter('feature:ai.requests.monthly:b2:2027-01')).toBe(1)
  })

  it('（对照）不带 day 的旧调用退到了新一天：昨天白扣、今天白送', async () => {
    await pro('b3')
    await setClock(BEFORE)
    await svc(`consume_daily_feature_quota('b3', 'ai.requests.daily', 'x')`)
    await setClock(AFTER)
    await svc(`consume_daily_feature_quota('b3', 'ai.requests.daily', 'x')`)
    expect(await svc(`refund_daily_feature_quota('b3', 'ai.requests.daily')`)).toBe(true)
    expect(await counter('feature:ai.requests.daily:b3:2026-12-31')).toBe(1)
    expect(await counter('feature:ai.requests.daily:b3:2027-01-01')).toBe(0)
  })

  it('只给 day 时月份取该日所在月；非法格式拒绝且不改任何计数', async () => {
    await pro('b4')
    await setClock(BEFORE)
    await svc(`consume_daily_feature_quota('b4', 'ai.requests.daily', 'x')`)
    await setClock(AFTER)
    expect(await svc(`refund_daily_feature_quota('b4', 'ai.requests.daily', '2026-12-31%', NULL)`)).toBe(false)
    expect(await svc(`refund_daily_feature_quota('b4', 'ai.requests.daily', NULL, '2026-1')`)).toBe(false)
    expect(await counter('feature:ai.requests.daily:b4:2026-12-31')).toBe(1)
    expect(await svc(`refund_daily_feature_quota('b4', 'ai.requests.daily', '2026-12-31', NULL)`)).toBe(true)
    expect(await counter('feature:ai.requests.monthly:b4:2026-12')).toBe(0)
  })

  it('账号时区决定零点：同一绝对时刻，Kiritimati（UTC+14）已是次日', async () => {
    await pro('b5')
    await setTz('b5', 'Pacific/Kiritimati')
    await setClock('2026-12-31T10:00:00Z') // 北京 18:00，基里巴斯 2027-01-01 00:00
    const r = await svc(`consume_daily_feature_quota('b5', 'linkcheck.daily', 'x')`)
    expect(r).toMatchObject({ day: '2027-01-01', month: '2027-01' })
  })
})

describe('AI token 账期：账号时区自然月（F-10 残余）', () => {
  it('reserve_quota 传 NULL 账期 → 按账号时区自然月记账并回传 period', async () => {
    await pro('t1')
    await setTz('t1', 'America/Los_Angeles')
    // 洛杉矶 11-30 19:00，北京已是 12-01 11:00
    await setClock('2026-12-01T03:00:00Z')
    const r = await svc(`reserve_quota('t1', 'ai.tokens.monthly', 500, NULL, 't1-r')`)
    expect(r).toMatchObject({ ok: true, period: '2026-11' })
    const [row] = await su<{ period: string }>(db, `SELECT period FROM usage_ledger WHERE ref = 't1-r'`)
    expect(row.period).toBe('2026-11')
  })

  it('my_ai_access：token 与次数同一账期、同一个重置时刻（账号时区下月 1 日 0 点）', async () => {
    await setClock('2026-12-01T03:00:00Z')
    const a = await rpc<J>(db, 'authenticated', 't1', `my_ai_access()`)
    expect(Number(a.monthly_used_tokens)).toBe(500)
    expect(a.monthly_resets_at).toBe(a.requests_month_resets_at)
    // 洛杉矶 2026-12-01 00:00 PST = 08:00Z
    expect(new Date(String(a.monthly_resets_at)).toISOString()).toBe('2026-12-01T08:00:00.000Z')
    const q = await rpc<J>(db, 'authenticated', 't1', `ai_quota_check('t1')`)
    expect(Number(q.used_tokens)).toBe(500)
    expect(new Date(String(q.resets_at)).toISOString()).toBe('2026-12-01T08:00:00.000Z')
  })

  it('跨过本地月界后新账期从 0 开始；旧账期的用量不再计入', async () => {
    await setClock('2026-12-01T08:00:01Z') // 洛杉矶 12-01 00:00:01
    const a = await rpc<J>(db, 'authenticated', 't1', `my_ai_access()`)
    expect(Number(a.monthly_used_tokens)).toBe(0)
    expect((await svc(`reserve_quota('t1', 'ai.tokens.monthly', 1, NULL, 't1-r2')`)).period).toBe('2026-12')
  })

  it('仍兼容显式传入账期（旧版云函数 / 运维脚本）', async () => {
    expect((await svc(`reserve_quota('t1', 'ai.tokens.monthly', 1, '2099-05', 't1-r3')`)).period).toBe('2099-05')
  })
})

describe('settle_quota：冲正永远记到预扣行的账期', () => {
  it('月末最后一秒预扣、次月第一秒结算：上月净用量 = 实际用量，本月不受影响', async () => {
    await pro('s1')
    await setClock('2026-11-30T15:59:59Z') // 北京 11-30 23:59:59
    const r = await svc(`reserve_quota('s1', 'ai.tokens.monthly', 2048, NULL, 's1-r')`)
    expect(r.period).toBe('2026-11')
    await setClock('2026-11-30T16:00:01Z') // 北京 12-01 00:00:01
    // 调用方（旧版 ai-chat）按结算时刻算出 '2026-12' 传进来，也必须记回 2026-11
    await svc(`settle_quota('s1-r', 300, '2026-12')`)
    const rows = await su<{ period: string; s: string }>(db, `
      SELECT period, sum(amount)::text AS s FROM usage_ledger WHERE user_id = 's1' GROUP BY period ORDER BY period`)
    expect(rows).toEqual([{ period: '2026-11', s: '300' }])
  })

  it('实际用量为负数时按 0 结算（不会把账期净值冲成负数）', async () => {
    await svc(`reserve_quota('s1', 'ai.tokens.monthly', 100, '2099-01', 's1-neg')`)
    await svc(`settle_quota('s1-neg', -50, '2099-01')`)
    const [r] = await su<{ s: string }>(db, `SELECT sum(amount)::text AS s FROM usage_ledger WHERE ref = 's1-neg'`)
    expect(r.s).toBe('0')
  })
})

describe('时区切换在本地零点那一刻生效', () => {
  it('pending 到点前一秒仍按旧时区，到点即按新时区', async () => {
    await makeUser(db, 'z1')
    await su(db, `INSERT INTO user_quota_tz (user_id, tz, pending_tz, pending_effective_at)
                  VALUES ('z1', 'Asia/Shanghai', 'Europe/London', '2026-12-09T16:00:00Z')`)
    await setClock('2026-12-09T15:59:59Z')
    expect(await svc(`_effective_quota_tz('z1')`)).toBe('Asia/Shanghai')
    expect(await svc(`_quota_today('z1')`)).toBe('2026-12-09')
    await setClock('2026-12-09T16:00:00Z')
    expect(await svc(`_effective_quota_tz('z1')`)).toBe('Europe/London')
    // 伦敦此刻 16:00，仍是 12-09：切换不会凭空多出一天
    expect(await svc(`_quota_today('z1')`)).toBe('2026-12-09')
  })
})

describe('深度解析失败退额：按提交时登记的键精确退还', () => {
  it('昨天提交、今天失败：退回昨天的键；今天的计数不动；只退一次；只认提交者本人', async () => {
    await su(db, `INSERT INTO private.rate_limit_counters (key, count, window_secs) VALUES
      ('extract-video:deep:v1:2026-12-31', 1, 90000), ('extract-video:deep:v1:2027-01-01', 1, 90000)`)
    expect(await svc(`register_deep_quota_job('v1', 'job-x', 'extract-video:deep:v1:2026-12-31')`)).toBe(true)
    expect(await svc(`register_deep_quota_job('v1', 'job-x', 'extract-video:deep:v1:2027-01-01')`)).toBe(false)

    expect(await svc(`refund_deep_quota_job('v2', 'job-x')`)).toEqual({ found: false, refunded: false })
    expect(await svc(`refund_deep_quota_job('v1', 'job-x')`)).toEqual({ found: true, refunded: true })
    expect(await svc(`refund_deep_quota_job('v1', 'job-x')`)).toEqual({ found: true, refunded: false })
    expect(await counter('extract-video:deep:v1:2026-12-31')).toBe(0)
    expect(await counter('extract-video:deep:v1:2027-01-01')).toBe(1)
  })

  it('已登记的 job 走旧 refund_deep_quota（今天的键）会因主键冲突被拒，不会二次退', async () => {
    await su(db, `INSERT INTO private.rate_limit_counters (key, count, window_secs) VALUES ('extract-video:deep:v3:2027-01-01', 1, 90000)`)
    await svc(`register_deep_quota_job('v3', 'job-y', 'extract-video:deep:v3:2026-12-31')`)
    expect(await svc(`refund_deep_quota('v3', 'job-y', 'extract-video:deep:v3:2027-01-01', 90000)`)).toBe(false)
    expect(await counter('extract-video:deep:v3:2027-01-01')).toBe(1)
  })

  it('（对照）未登记时旧逻辑：首次调用就记为已退，第二次（昨天的键）永远到不了', async () => {
    await su(db, `INSERT INTO private.rate_limit_counters (key, count, window_secs) VALUES ('extract-video:deep:v4:2026-12-31', 1, 90000)`)
    expect(await svc(`refund_deep_quota('v4', 'job-z', 'extract-video:deep:v4:2027-01-01', 90000)`)).toBe(true)
    expect(await svc(`refund_deep_quota('v4', 'job-z', 'extract-video:deep:v4:2026-12-31', 90000)`)).toBe(false)
    expect(await counter('extract-video:deep:v4:2026-12-31')).toBe(1)
  })

  it('注销清理覆盖登记行', async () => {
    await makeUser(db, 'v5')
    await svc(`register_deep_quota_job('v5', 'job-p', 'extract-video:deep:v5:2026-12-31')`)
    await su(db, `SELECT purge_user_data('v5')`)
    expect(await su(db, `SELECT 1 FROM private.deep_quota_refunds WHERE uid = 'v5'`)).toEqual([])
  })
})
