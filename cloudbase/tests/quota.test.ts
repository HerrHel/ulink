/**
 * 配额与时区契约：两段式预扣、终身试用、每日 / 每月功能额度、限流计数器清理口径、账号时区切换。
 *
 * now() 无法伪造，所以跨日 / 跨月 / 跨时区只断言与当前时刻无关的不变量：
 * 「下一个本地零点」在未来 25 小时内、落在本地次日；额度键随生效时区而定；改时区只在本地零点生效。
 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { makeUser, MIGRATIONS_DIR, ok, openDb, rpc, run, su } from './harness'

let db: PGlite
type J = Record<string, unknown>
const svc = <T = J>(call: string, params: unknown[] = []) => rpc<T>(db, 'service_role', null, call, params)

async function pro(uid: string) {
  await makeUser(db, uid)
  await su(db, `INSERT INTO entitlements (user_id, plan_id, status, expires_at) VALUES ($1, 'plus_monthly', 'active', now() + interval '30 days')
                ON CONFLICT (user_id) DO UPDATE SET plan_id = 'plus_monthly', status = 'active', expires_at = now() + interval '30 days'`, [uid])
}

beforeAll(async () => { db = await openDb() })
afterAll(async () => { await db?.close() })

describe('两段式预扣 reserve_quota / settle_quota', () => {
  it('超过月度上限即拒；结算冲正后可继续用；同一 ref 重复结算只记一次', async () => {
    await pro('q1')
    const [p] = await su<{ lim: string }>(db, `SELECT features->>'ai.tokens.monthly' AS lim FROM plans WHERE id = 'plus_monthly'`)
    const lim = Number(p.lim)
    expect((await svc(`reserve_quota('q1', 'ai.tokens.monthly', $1, '2099-01', 'ref-1')`, [lim - 10])).ok).toBe(true)
    expect((await svc(`reserve_quota('q1', 'ai.tokens.monthly', 20, '2099-01', 'ref-2')`)).reason).toBe('quota_exceeded')
    await svc(`settle_quota('ref-1', 100, '2099-01')`)
    await svc(`settle_quota('ref-1', 1, '2099-01')`)
    const [u] = await su<{ s: string }>(db, `SELECT sum(amount) AS s FROM usage_ledger WHERE user_id = 'q1' AND period = '2099-01'`)
    expect(Number(u.s)).toBe(100)
    expect((await svc(`reserve_quota('q1', 'ai.tokens.monthly', 20, '2099-01', 'ref-3')`)).ok).toBe(true)
  })

  it('账期互不串：下个月从 0 开始', async () => {
    expect((await svc(`reserve_quota('q1', 'ai.tokens.monthly', 1000, '2099-02', 'ref-4')`)).ok).toBe(true)
  })

  it('过期 / 退款权益回落免费档（免费档无 token 额度 → not_in_plan）', async () => {
    await pro('q2')
    await su(db, `UPDATE entitlements SET expires_at = now() - interval '1 second' WHERE user_id = 'q2'`)
    expect((await svc(`reserve_quota('q2', 'ai.tokens.monthly', 1, '2099-01', 'ref-q2')`)).reason).toBe('not_in_plan')
  })

  it('settle_quota 对不存在的 ref 静默无副作用', async () => {
    await svc(`settle_quota('no-such-ref', 5, '2099-01')`)
    expect(await su(db, `SELECT 1 FROM usage_ledger WHERE ref = 'no-such-ref'`)).toEqual([])
  })
})

describe('免费终身试用 consume_ai_access', () => {
  it('封禁期间免费与会员都不能用 AI，不扣次数；解封后恢复', async () => {
    await makeUser(db, 'ban-free'); await pro('ban-pro')
    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ('ban-free', now() + interval '1 day'), ('ban-pro', now() + interval '1 day')
                  ON CONFLICT (user_id) DO UPDATE SET banned_until = EXCLUDED.banned_until`)
    for (const u of ['ban-free', 'ban-pro']) {
      expect(await svc(`consume_ai_access('${u}')`)).toEqual({ ok: false, tier: 'banned', reason: 'banned' })
      expect(await svc(`charge_ai_turn('${u}', 'turn-ban-0001')`)).toMatchObject({ ok: false, reason: 'banned' })
    }
    expect(await su(db, `SELECT 1 FROM ai_trial_usage WHERE user_id LIKE 'ban-%'`)).toEqual([])
    expect(await su(db, `SELECT 1 FROM private.rate_limit_counters WHERE key LIKE 'feature:%:ban-%'`)).toEqual([])
    await su(db, `UPDATE user_security SET banned_until = NULL WHERE user_id LIKE 'ban-%'`)
    expect(await svc(`consume_ai_access('ban-free')`)).toMatchObject({ ok: true, tier: 'trial', used: 1 })
    expect(await svc(`consume_ai_access('ban-pro')`)).toMatchObject({ ok: true, tier: 'pro' })
  })

  it('恰好放行 ai.trial.total 次，退还后可再用一次；付费档不扣试用', async () => {
    await makeUser(db, 't1')
    const [p] = await su<{ n: string }>(db, `SELECT features->>'ai.trial.total' AS n FROM plans WHERE id = 'free'`)
    const n = Number(p.n)
    let passed = 0
    for (let i = 0; i < n + 3; i++) if ((await svc(`consume_ai_access('t1')`)).ok) passed++
    expect(passed).toBe(n)
    await svc(`refund_ai_trial('t1')`)
    expect((await svc(`consume_ai_access('t1')`)).ok).toBe(true)
    expect((await svc(`consume_ai_access('t1')`)).ok).toBe(false)
    await pro('t2')
    expect((await svc(`consume_ai_access('t2')`)).tier).toBe('pro')
    expect(await su(db, `SELECT 1 FROM ai_trial_usage WHERE user_id = 't2'`)).toEqual([])
  })

  it('新账号 10 次；调整前注册的账号保底 30 次，扣次与展示同一上限，重复执行迁移不影响新账号', async () => {
    const free = await su<{ n: string }>(db, `SELECT features->>'ai.trial.total' AS n FROM plans WHERE id = 'free'`)
    expect(free[0].n).toBe('10')
    await makeUser(db, 'old1')
    await makeUser(db, 'new1')
    await su(db, `UPDATE auth.users SET created_at = '2026-12-01' WHERE sub = 'old1'`)
    await su(db, `UPDATE auth.users SET created_at = '2027-01-01' WHERE sub <> 'old1'`)
    await su(db, `INSERT INTO ai_trial_usage (user_id, used) VALUES ('old1', 12)`)
    const sql = readFileSync(resolve(MIGRATIONS_DIR, '20261224000002_ai_trial_limit_10.sql'), 'utf8')
    await db.exec(sql)
    await db.exec(sql)
    // 已用次数不变，只补保底
    expect(await su(db, `SELECT used, limit_floor FROM ai_trial_usage WHERE user_id = 'old1'`)).toEqual([{ used: 12, limit_floor: 30 }])
    expect(await svc(`consume_ai_access('old1')`)).toMatchObject({ ok: true, used: 13, limit: 30 })
    for (const [uid, limit, remaining] of [['old1', 30, 17], ['new1', 10, 10]] as const) {
      const r = await run<{ r: unknown }>(db, 'authenticated', uid, `SELECT my_ai_access() AS r`)
      expect(r.rows[0].r).toMatchObject({ tier: 'trial', limit, remaining })
    }
  })

  it('试用次数不会被退成负数', async () => {
    await makeUser(db, 't3')
    await svc(`refund_ai_trial('t3')`)
    await svc(`consume_ai_access('t3')`)
    await svc(`refund_ai_trial('t3')`)
    await svc(`refund_ai_trial('t3')`)
    const [r] = await su<{ used: number }>(db, `SELECT used FROM ai_trial_usage WHERE user_id = 't3'`)
    expect(r.used).toBe(0)
  })
})

describe('按一次提问计次 charge_ai_turn / release_ai_turn', () => {
  type Charge = { ok: boolean; covered?: boolean; tier?: string; charge_id?: string; reason?: string; scope?: string }
  const charge = (uid: string, turn: string | null) => svc<Charge>('charge_ai_turn($1, $2)', [uid, turn])
  const release = (uid: string, id?: string) => svc<boolean>('release_ai_turn($1, $2)', [uid, id])
  const used = async (uid: string) => (await su<{ used: number }>(db, 'SELECT used FROM ai_trial_usage WHERE user_id = $1', [uid]))[0]?.used ?? 0
  const daily = async (uid: string) => Number((await su<{ n: string }>(db, `SELECT coalesce(sum(count), 0) AS n FROM private.rate_limit_counters WHERE key LIKE 'feature:ai.requests.%:' || $1 || ':%'`, [uid]))[0].n)

  it('同一提问 12 个请求只扣 1 次，第 13 个重新扣；换提问、换用户、不带标识都各自扣', async () => {
    await makeUser(db, 'c1')
    await makeUser(db, 'c2')
    for (let i = 0; i < 12; i++) expect(await charge('c1', 'turn-0001')).toMatchObject({ ok: true, tier: 'trial', covered: i > 0 })
    expect(await used('c1')).toBe(1)
    expect((await charge('c1', 'turn-0001')).covered).toBe(false)
    await charge('c1', 'turn-0002')
    await charge('c1', null)
    await charge('c1', null)
    expect(await used('c1')).toBe(5)
    await charge('c2', 'turn-0001')
    expect(await used('c2')).toBe(1)
  })

  it('超过 10 分钟重新扣；一天前的登记顺手清掉', async () => {
    await makeUser(db, 'c3')
    await charge('c3', 'turn-0001')
    await su(db, `UPDATE private.ai_turn_charges SET created_at = now() - interval '11 minutes' WHERE uid = 'c3'`)
    expect((await charge('c3', 'turn-0001')).covered).toBe(false)
    await su(db, `UPDATE private.ai_turn_charges SET created_at = now() - interval '2 days' WHERE uid = 'c3'`)
    await charge('c3', 'turn-0002')
    expect(await su(db, `SELECT turn_id FROM private.ai_turn_charges WHERE uid = 'c3'`)).toEqual([{ turn_id: 'turn-0002' }])
  })

  it('全部请求都失败才退还；有一个成功就不退；不能重复退、不能退别人的', async () => {
    await makeUser(db, 'c4')
    const a = await charge('c4', 'turn-0001')
    await charge('c4', 'turn-0001')
    expect(await release('c4', a.charge_id)).toBe(false)
    expect(await used('c4')).toBe(1)
    expect(await release('c2', a.charge_id)).toBe(false)
    expect(await release('c4', a.charge_id)).toBe(true)
    expect(await release('c4', a.charge_id)).toBe(false)
    expect(await release('c4', 'x')).toBe(false)
    expect(await used('c4')).toBe(0)
    // 退还后重试重新扣
    expect((await charge('c4', 'turn-0001')).covered).toBe(false)
    expect(await used('c4')).toBe(1)
  })

  it('次数用完：新提问被拒且不登记，同一提问的后续请求不能搭便车', async () => {
    await makeUser(db, 'c5')
    await su(db, `INSERT INTO ai_trial_usage (user_id, used) VALUES ('c5', 9)`)
    expect((await charge('c5', 'turn-0001')).ok).toBe(true)
    for (let i = 0; i < 3; i++) expect(await charge('c5', 'turn-0002')).toMatchObject({ ok: false, reason: 'trial_exhausted' })
    // 最后一次扣费的提问仍可继续
    expect(await charge('c5', 'turn-0001')).toMatchObject({ ok: true, covered: true })
  })

  it('PRO：同一提问只计 1 次每日与每月，不动试用；失败两处都退；用完按 scope 拒绝', async () => {
    await pro('c6')
    const a = await charge('c6', 'turn-0001')
    expect(await charge('c6', 'turn-0001')).toMatchObject({ covered: true, tier: 'pro' })
    expect(await daily('c6')).toBe(2)
    expect(await used('c6')).toBe(0)
    await release('c6', a.charge_id)
    expect(await release('c6', a.charge_id)).toBe(true)
    expect(await daily('c6')).toBe(0)
    await charge('c6', 'turn-0002')
    await su(db, `UPDATE private.rate_limit_counters SET count = 1000000 WHERE key LIKE 'feature:ai.requests.monthly:c6:%'`)
    expect(await charge('c6', 'turn-0003')).toMatchObject({ ok: false, tier: 'pro', scope: 'monthly' })
  })

  describe('按请求归类限量（20261227000001）', () => {
    const kinded = (uid: string, turn: string, kind: string, fp: string | null = null) => svc<Charge>('charge_ai_turn($1, $2, $3, $4)', [uid, turn, kind, fp])

    it('一次提问的合法组合（改写 1 + 提问 1 + 续轮 4 + 批量 6）只扣 1 次', async () => {
      await makeUser(db, 'k1')
      await kinded('k1', 'turn-0001', 'helper')
      await kinded('k1', 'turn-0001', 'question', 'fp-a')
      for (let i = 0; i < 4; i++) expect((await kinded('k1', 'turn-0001', 'followup')).covered).toBe(true)
      for (let i = 0; i < 6; i++) expect((await kinded('k1', 'turn-0001', 'helper')).covered).toBe(true)
      expect(await used('k1')).toBe(1)
    })

    it('同一标识换问题重新扣；内容相同的重试最多 3 次；续轮、辅助超限重新扣', async () => {
      await makeUser(db, 'k2')
      for (let i = 0; i < 3; i++) expect((await kinded('k2', 'turn-0001', 'question', 'fp-a')).covered).toBe(i > 0)
      expect((await kinded('k2', 'turn-0001', 'question', 'fp-a')).covered).toBe(false)
      expect((await kinded('k2', 'turn-0001', 'question', 'fp-b')).covered).toBe(false)
      expect(await used('k2')).toBe(3)
      for (let i = 0; i < 5; i++) expect((await kinded('k2', 'turn-0001', 'followup')).covered).toBe(i < 4)
      for (let i = 0; i < 8; i++) expect((await kinded('k2', 'turn-0002', 'helper')).covered).toBe(i > 0 && i < 7)
      expect(await used('k2')).toBe(6)
      expect((await kinded('k2', 'turn-0002', 'other')).covered).toBe(false)
    })

    it('失败把名额还回：重试不多扣', async () => {
      await makeUser(db, 'k3')
      const h = await kinded('k3', 'turn-0001', 'helper')
      for (let i = 0; i < 6; i++) {
        expect((await kinded('k3', 'turn-0001', 'followup')).covered).toBe(true)
        expect(await svc('release_ai_turn($1, $2, $3)', ['k3', h.charge_id, 'followup'])).toBe(false)
      }
      expect(await used('k3')).toBe(1)
      expect(await svc('release_ai_turn($1, $2, $3)', ['k3', h.charge_id, 'helper'])).toBe(true)
      expect(await used('k3')).toBe(0)
    })
  })

  it('PRO 三档额度一致：1000 次/月、100 次/日、600 万 token；免费档不变', async () => {
    const rows = await su<{ id: string; m: string; d: string; t: string }>(db, `SELECT id, features->>'ai.requests.monthly' m, features->>'ai.requests.daily' d, features->>'ai.tokens.monthly' t FROM plans WHERE features ? 'ai.requests.monthly' ORDER BY id`)
    expect(rows.map((r) => r.id)).toEqual(expect.arrayContaining(['plus_monthly', 'plus_yearly', 'pro_quarterly']))
    for (const r of rows) expect([r.m, r.d, r.t]).toEqual(['1000', '100', '6000000'])
  })

  it('普通用户不能直接调用', async () => {
    for (const role of ['anon', 'authenticated'] as const) {
      expect((await run(db, role, 'c1', `SELECT charge_ai_turn('c1', 'turn-0009')`)).error?.code).toBe('42501')
      expect((await run(db, role, 'c1', `SELECT release_ai_turn('c1', '1')`)).error?.code).toBe('42501')
    }
  })
})

describe('每日功能额度 consume_daily_feature_quota', () => {
  it('免费档 linkcheck.daily 恰好放行 N 次；非白名单功能名拒绝', async () => {
    await makeUser(db, 'd1')
    const [p] = await su<{ n: string }>(db, `SELECT features->>'linkcheck.daily' AS n FROM plans WHERE id = 'free'`)
    let passed = 0
    for (let i = 0; i < Number(p.n) + 2; i++) if ((await svc(`consume_daily_feature_quota('d1', 'linkcheck.daily', 'x')`)).ok) passed++
    expect(passed).toBe(Number(p.n))
    expect((await svc(`consume_daily_feature_quota('d1', 'storage.bytes', 'x')`)).reason).toBe('bad_args')
  })

  it('免费档 video.deep.daily=0 直接拒绝且不留计数', async () => {
    const r = await svc(`consume_daily_feature_quota('d1', 'video.deep.daily', 'x')`)
    expect(r.ok).toBe(false)
    expect(await su(db, `SELECT 1 FROM private.rate_limit_counters WHERE key LIKE 'feature:video.deep.daily:d1:%'`)).toEqual([])
  })

  it('PRO 每月次数耗尽：拒绝且退还当日次数，月度计数不虚高', async () => {
    await pro('d2')
    const [p] = await su<{ m: string }>(db, `SELECT features->>'ai.requests.monthly' AS m FROM plans WHERE id = 'plus_monthly'`)
    const m = Number(p.m)
    const monthKey = await svc<string>(`'feature:ai.requests.monthly:d2:' || _quota_month('d2')`)
    const dayKey = await svc<string>(`'feature:ai.requests.daily:d2:' || _quota_today('d2')`)
    await su(db, `INSERT INTO private.rate_limit_counters (key, count, window_secs) VALUES ($1, $2, 2764800)`, [monthKey, m])
    const r = await svc(`consume_daily_feature_quota('d2', 'ai.requests.daily', 'x')`)
    expect(r.scope).toBe('monthly')
    const rows = await su<{ key: string; count: number }>(db, `SELECT key, count FROM private.rate_limit_counters WHERE key = ANY($1) ORDER BY key`, [[dayKey, monthKey]])
    expect(Object.fromEntries(rows.map((x) => [x.key, x.count]))).toEqual({ [dayKey]: 0, [monthKey]: m })
  })

  it('refund_daily_feature_quota 与 consume 对称：日、月各退一次', async () => {
    await pro('d3')
    await svc(`consume_daily_feature_quota('d3', 'ai.requests.daily', 'x')`)
    expect(await svc(`refund_daily_feature_quota('d3', 'ai.requests.daily')`)).toBe(true)
    const rows = await su<{ count: number }>(db, `SELECT count FROM private.rate_limit_counters WHERE key LIKE 'feature:ai.requests.%:d3:%'`)
    expect(rows.map((x) => x.count)).toEqual([0, 0])
    expect(await svc(`refund_daily_feature_quota('d3', 'ai.requests.daily')`)).toBe(false)
  })

  it('refund_deep_quota 按 job_id 幂等', async () => {
    await su(db, `INSERT INTO private.rate_limit_counters (key, count, window_secs) VALUES ('deep-k', 2, 90000)`)
    expect(await svc(`refund_deep_quota('d1', 'job-1', 'deep-k', 90000)`)).toBe(true)
    expect(await svc(`refund_deep_quota('d1', 'job-1', 'deep-k', 90000)`)).toBe(false)
    const [r] = await su<{ count: number }>(db, `SELECT count FROM private.rate_limit_counters WHERE key = 'deep-k'`)
    expect(r.count).toBe(1)
  })
})

describe('consume_rate_limit 窗口与清理口径', () => {
  it('窗口内计数累加、超限返回 false', async () => {
    const res: boolean[] = []
    for (let i = 0; i < 4; i++) res.push(await svc<boolean>(`consume_rate_limit('rl-a', 3, 60)`))
    expect(res).toEqual([true, true, true, false])
  })

  it('短窗口调用触发的清理不会删掉长窗口（日 / 月）计数', async () => {
    await su(db, `INSERT INTO private.rate_limit_counters (key, window_start, count, window_secs) VALUES
      ('rl-month', now() - interval '20 days', 7, 2764800),
      ('rl-day',   now() - interval '20 hours', 5, 90000),
      ('rl-stale', now() - interval '10 minutes', 1, 60)`)
    // 清理是 5% 概率触发：直接执行最新定义里的清理语句等价物，验证口径
    for (let i = 0; i < 200; i++) await svc(`consume_rate_limit('rl-short-' || $1, 100, 60)`, [i % 3])
    const rows = await su<{ key: string }>(db, `SELECT key FROM private.rate_limit_counters WHERE key IN ('rl-month','rl-day','rl-stale') ORDER BY key`)
    expect(rows.map((r) => r.key)).toContain('rl-month')
    expect(rows.map((r) => r.key)).toContain('rl-day')
  })
})

describe('账号额度时区', () => {
  const ZONES = ['Asia/Shanghai', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/New_York', 'Europe/London',
    'Australia/Lord_Howe', 'Asia/Kathmandu', 'America/Santiago', 'America/Havana', 'Africa/Casablanca']

  it.each(ZONES)('_next_local_midnight(%s)：在未来 25 小时内，且是本地次日的开始', async (tz) => {
    const [r] = await su<{ ahead: boolean; within: boolean; next_day: boolean; hour: number }>(db, `
      WITH m AS (SELECT _next_local_midnight($1) AS t)
      SELECT t > now() AS ahead,
             t <= now() + interval '25 hours' AS within,
             (t AT TIME ZONE $1)::date = (now() AT TIME ZONE $1)::date + 1 AS next_day,
             extract(hour FROM t AT TIME ZONE $1)::int AS hour
        FROM m`, [tz])
    expect(r.ahead && r.within && r.next_day).toBe(true)
    // 本地零点因夏令时不存在时（如 Santiago / Havana 的切换日）允许落在 01:00
    expect([0, 1]).toContain(r.hour)
  })

  it.each(ZONES)('_next_local_month_start(%s)：落在本地下月 1 日', async (tz) => {
    const [r] = await su<{ ok: boolean }>(db, `
      SELECT (_next_local_month_start($1) AT TIME ZONE $1)::date
             = (date_trunc('month', now() AT TIME ZONE $1) + interval '1 month')::date AS ok`, [tz])
    expect(r.ok).toBe(true)
  })

  it('未登记时区按北京时间；_quota_today / _quota_month 与生效时区一致', async () => {
    await makeUser(db, 'tz0')
    const [r] = await su<{ d: string; m: string; want_d: string; want_m: string }>(db, `
      SELECT _quota_today('tz0') AS d, _quota_month('tz0') AS m,
             to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD') AS want_d,
             to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM') AS want_m`)
    expect([r.d, r.m]).toEqual([r.want_d, r.want_m])
  })

  it('非法时区 / 未登录拒绝', async () => {
    await makeUser(db, 'tz1')
    expect((await rpc<J>(db, 'authenticated', 'tz1', `set_my_timezone('Mars/Olympus', false)`)).reason).toBe('bad_tz')
    expect((await rpc<J>(db, 'authenticated', 'tz1', `set_my_timezone($1, false)`, ['x'.repeat(65)])).reason).toBe('bad_tz')
    expect((await rpc<J>(db, 'authenticated', null, `set_my_timezone('UTC', false)`)).reason).toBe('login_required')
  })

  it('首次登记且今天无用量：立即生效', async () => {
    await makeUser(db, 'tz2')
    const r = await rpc<J>(db, 'authenticated', 'tz2', `set_my_timezone('Pacific/Kiritimati', true)`)
    expect(r.quota_tz).toBe('Pacific/Kiritimati')
    expect(r.pending_tz).toBeNull()
  })

  it('首次登记但今天（北京时间）已有用量：挂起到北京时间下一个零点，额度键不变', async () => {
    await pro('tz3')
    await svc(`consume_daily_feature_quota('tz3', 'linkcheck.daily', 'x')`)
    const before = await svc<string>(`_quota_today('tz3')`)
    const r = await rpc<J>(db, 'authenticated', 'tz3', `set_my_timezone('Pacific/Kiritimati', true)`)
    expect(r.quota_tz).toBe('Asia/Shanghai')
    expect(r.pending_tz).toBe('Pacific/Kiritimati')
    expect(await svc<string>(`_quota_today('tz3')`)).toBe(before)
    const [w] = await su<{ ok: boolean }>(db, `SELECT pending_effective_at = _next_local_midnight('Asia/Shanghai') AS ok FROM user_quota_tz WHERE user_id = 'tz3'`)
    expect(w.ok).toBe(true)
  })

  it('再次修改：在当前时区的下一个零点生效，30 天冷却；改回生效时区撤销挂起且不占冷却', async () => {
    await makeUser(db, 'tz4')
    await rpc(db, 'authenticated', 'tz4', `set_my_timezone('Europe/London', true)`)
    const r1 = await rpc<J>(db, 'authenticated', 'tz4', `set_my_timezone('America/New_York', false)`)
    expect(r1.pending_tz).toBe('America/New_York')
    const [w] = await su<{ ok: boolean }>(db, `SELECT pending_effective_at = _next_local_midnight('Europe/London') AS ok FROM user_quota_tz WHERE user_id = 'tz4'`)
    expect(w.ok).toBe(true)
    // 冷却期内换第三个时区被拒
    expect((await rpc<J>(db, 'authenticated', 'tz4', `set_my_timezone('Asia/Tokyo', false)`)).reason).toBe('cooldown')
    // 改回当前生效时区：撤销挂起
    const r2 = await rpc<J>(db, 'authenticated', 'tz4', `set_my_timezone('Europe/London', false)`)
    expect(r2.pending_tz).toBeNull()
  })

  it('p_initial=true 不覆盖已登记的时区（客户端每次启动上报不能绕过冷却）', async () => {
    const r = await rpc<J>(db, 'authenticated', 'tz4', `set_my_timezone('Asia/Tokyo', true)`)
    expect(r.reason).toBe('already_set')
    expect(r.quota_tz).toBe('Europe/London')
  })

  it('用户不能直接写 user_quota_tz 绕过冷却', async () => {
    const r = await ok(db, 'authenticated', 'tz4', `SELECT has_table_privilege('authenticated', 'public.user_quota_tz', 'UPDATE') AS u`)
    expect(r[0]).toEqual({ u: false })
  })

  it('[F-10] AI token 月度展示与执行同口径（ai.tokens.monthly 账本，20261201000010）', async () => {
    // 修复前：展示读 metric=ai.chars ÷ 2，与执行（ai.tokens.monthly）不是同一个数。
    // 2026-12-08 起账期也统一为账号时区自然月（未登记时区 = 北京），见 boundary.test.ts。
    await pro('tz5')
    await svc(`reserve_quota('tz5', 'ai.tokens.monthly', 1234, to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM'), 'tz5-r')`)
    const r = await rpc<J>(db, 'authenticated', 'tz5', `my_ai_access()`)
    expect(Number(r.monthly_used_tokens)).toBe(1234)
    // 结算冲正后展示随之变化；影子计量 ai.chars 不再计入
    await svc(`settle_quota('tz5-r', 1000, to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM'))`)
    await svc(`record_usage('tz5', 'ai.chars', 99999, 'tz5-r:usage', to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM'))`)
    expect(Number((await rpc<J>(db, 'authenticated', 'tz5', `my_ai_access()`)).monthly_used_tokens)).toBe(1000)
    expect(Number((await rpc<J>(db, 'authenticated', 'tz5', `ai_quota_check('tz5')`)).used_tokens)).toBe(1000)
  })
})

describe('ai_quota_check / my_entitlement 自证身份', () => {
  it('authenticated 只能查自己', async () => {
    await pro('me1')
    expect((await rpc<J>(db, 'authenticated', 'me1', `ai_quota_check('someone-else')`)).status).toBe('forbidden')
    expect((await rpc<J>(db, 'authenticated', 'me1', `ai_quota_check('me1')`)).plan_id).toBe('plus_monthly')
    expect((await rpc<J>(db, 'authenticated', 'me1', `my_entitlement()`)).plan_id).toBe('plus_monthly')
    expect((await rpc<J>(db, 'authenticated', null, `my_entitlement()`)).status).toBe('anonymous')
  })
})
