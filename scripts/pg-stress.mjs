/**
 * 真实 PostgreSQL 并发 / 锁等待 / 零点边界压测（2026-12-08 HTTP 入口层审计）
 *
 * 为什么要有它：cloudbase/tests/ 的 PGlite 是单连接 WASM，死锁、锁等待、并发双花一律测不出来
 * （DB_AUDIT_20261201 §局限）。本脚本在一个**真实的多连接 PG 17**上从零回放全部迁移，然后用连接池
 * 打并发，把「静态断言 / 单连接推理」换成可观测的结果。
 *
 * 数据库来源（二选一）：
 *   - ULINK_PG_URL=postgres://user:pass@host:port/db  指向一个**可丢弃**的空库（会建角色、建对象）；
 *   - 不设时用 devDependency `embedded-postgres`（版本钉在线上同款 17.11）在临时目录起一个实例，跑完即删。
 * ⚠️ 绝不要把 ULINK_PG_URL 指向线上库。
 *
 * 用法：npm run test:pg-stress          （退出码 0 = 全部不变量成立；1 = 有不变量被打破）
 *       LV_STRESS_SCALE=3 npm run test:pg-stress   放大并发规模
 */
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { performance } from 'node:perf_hooks'
import pg from 'pg'

const ROOT = resolve(import.meta.dirname, '..')
const MIGRATIONS = resolve(ROOT, 'cloudbase/migrations')
const STUB = resolve(ROOT, 'cloudbase/tests/cloudbase-stub.sql')
const SCALE = Math.max(1, Number(process.env.LV_STRESS_SCALE || 1))
const POOL_SIZE = 48

const results = []
let failed = 0

function record(name, pass, facts) {
  results.push({ name, pass, ...facts })
  if (!pass) failed++
  const mark = pass ? '✔' : '✖'
  console.log(`${mark} ${name}`)
  for (const [k, v] of Object.entries(facts)) {
    if (k === 'samples' && Array.isArray(v)) continue
    console.log(`    ${k}: ${typeof v === 'object' ? JSON.stringify(v) : v}`)
  }
}

function pct(arr, p) {
  if (!arr.length) return 0
  const s = [...arr].sort((a, b) => a - b)
  return Math.round(s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))] * 10) / 10
}

// ── 数据库准备 ─────────────────────────────────────────────────────────

async function startDatabase() {
  if (process.env.ULINK_PG_URL) {
    return { url: process.env.ULINK_PG_URL, stop: async () => {} }
  }
  const { default: EmbeddedPostgres } = await import('embedded-postgres')
  const dir = mkdtempSync(join(tmpdir(), 'ulink-pg-stress-'))
  const port = 55000 + Math.floor(Math.random() * 5000)
  const ep = new EmbeddedPostgres({
    databaseDir: dir,
    user: 'postgres',
    password: 'stress',
    port,
    persistent: false,
    postgresFlags: ['-c', 'max_connections=200', '-c', 'deadlock_timeout=200ms', '-c', 'log_lock_waits=on'],
    onLog: () => {},
    onError: () => {},
  })
  await ep.initialise()
  await ep.start()
  await ep.createDatabase('ulink_stress')
  return {
    url: `postgres://postgres:stress@127.0.0.1:${port}/ulink_stress`,
    stop: async () => {
      await ep.stop().catch(() => {})
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

async function replay(pool) {
  const c = await pool.connect()
  try {
    await c.query(readFileSync(STUB, 'utf8'))
    const files = readdirSync(MIGRATIONS).filter((f) => f.endsWith('.sql')).sort()
    const replayFiles = loadTest ? files.filter(f => f !== cursorFile) : files
    for (const f of replayFiles) {
      try {
        await c.query(readFileSync(resolve(MIGRATIONS, f), 'utf8'))
      } catch (e) {
        throw new Error(`迁移回放失败 ${f}: ${e.message}`)
      }
    }
    const [{ version }] = (await c.query('SHOW server_version')).rows.map((r) => ({ version: r.server_version }))
    return { migrations: replayFiles.length, version }
  } finally {
    c.release()
  }
}

/** 以 service_role 跑一条语句（独立事务）；返回 { rows, ms, code } */
async function asRole(pool, role, sql, params = [], uid = null) {
  const c = await pool.connect()
  const t0 = performance.now()
  try {
    await c.query('BEGIN')
    if (uid) await c.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [uid])
    await c.query(`SET LOCAL ROLE ${role}`)
    const r = await c.query(sql, params)
    await c.query('COMMIT')
    return { rows: r.rows, ms: performance.now() - t0, code: null }
  } catch (e) {
    await c.query('ROLLBACK').catch(() => {})
    return { rows: [], ms: performance.now() - t0, code: e.code || 'ERR', message: e.message }
  } finally {
    c.release()
  }
}
const svc = (pool, sql, params) => asRole(pool, 'service_role', sql, params)
const su = async (pool, sql, params = []) => (await pool.query(sql, params)).rows

/** 并发执行 n 个任务（一次性全部发出，由连接池排队） */
async function storm(n, fn) {
  return Promise.all(Array.from({ length: n }, (_, i) => fn(i)))
}

function errorCodes(rs) {
  const m = {}
  for (const r of rs) if (r.code) m[r.code] = (m[r.code] || 0) + 1
  return m
}

async function makePro(pool, uid) {
  await su(pool, `INSERT INTO auth.users (sub, email) VALUES ($1, $1 || '@stress.test') ON CONFLICT (sub) DO NOTHING`, [uid])
  await su(pool, `INSERT INTO entitlements (user_id, plan_id, status, expires_at) VALUES ($1, 'plus_monthly', 'active', now() + interval '30 days')
                  ON CONFLICT (user_id) DO UPDATE SET plan_id = 'plus_monthly', status = 'active', expires_at = now() + interval '30 days'`, [uid])
}

async function setClock(pool, iso) {
  await su(pool, iso
    ? `CREATE OR REPLACE FUNCTION public._quota_now() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT '${iso}'::timestamptz $$`
    : `CREATE OR REPLACE FUNCTION public._quota_now() RETURNS timestamptz LANGUAGE sql STABLE AS $$ SELECT now() $$`)
}

// ── 场景 ───────────────────────────────────────────────────────────────

/** S1 reserve_quota 防双花：并发预扣同一 (uid, metric, period) 不得超过月度上限 */
async function s1ReserveDoubleSpend(pool) {
  await makePro(pool, 'st-r1')
  const [{ lim }] = await su(pool, `SELECT (features->>'ai.tokens.monthly')::numeric AS lim FROM plans WHERE id = 'plus_monthly'`)
  const L = Number(lim)
  const amount = Math.floor(L / 8)
  const n = 64 * SCALE
  const rs = await storm(n, (i) => svc(pool, `SELECT reserve_quota('st-r1', 'ai.tokens.monthly', $1, 'stress-01', $2) AS v`, [amount, `st-r1-${i}`]))
  const okCount = rs.filter((r) => r.rows[0]?.v?.ok === true).length
  const [{ s }] = await su(pool, `SELECT coalesce(sum(amount), 0)::numeric AS s FROM usage_ledger WHERE user_id = 'st-r1' AND period = 'stress-01'`)
  const lat = rs.map((r) => r.ms)
  record('S1 并发预扣不超月度上限（advisory lock 串行化）', okCount === Math.floor(L / amount) && Number(s) <= L && !Object.keys(errorCodes(rs)).length, {
    concurrent: n, limit: L, amount, passed: okCount, expectedPassed: Math.floor(L / amount), ledgerSum: Number(s),
    errors: errorCodes(rs), latencyMs: { p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), max: pct(lat, 100) },
  })
}

/** S2 settle_quota 同一 ref 并发结算只落一行冲正 */
async function s2SettleIdempotent(pool) {
  await makePro(pool, 'st-s2')
  await svc(pool, `SELECT reserve_quota('st-s2', 'ai.tokens.monthly', 1000, NULL, 'st-s2-ref')`)
  const n = 32 * SCALE
  const rs = await storm(n, (i) => svc(pool, `SELECT settle_quota('st-s2-ref', $1, 'ignored')`, [100 + i]))
  const rows = await su(pool, `SELECT kind, count(*)::int AS n, sum(amount)::numeric AS s FROM usage_ledger WHERE ref = 'st-s2-ref' GROUP BY kind ORDER BY kind`)
  const settle = rows.find((r) => r.kind === 'settle')
  const net = rows.reduce((a, r) => a + Number(r.s), 0)
  record('S2 同一 ref 并发结算只冲正一次', settle?.n === 1 && net >= 100 && net < 100 + n && !Object.keys(errorCodes(rs)).length, {
    concurrent: n, settleRows: settle?.n ?? 0, netAfterSettle: net, errors: errorCodes(rs),
  })
}

/** S3 多用户预扣 / 结算混合风暴：账本守恒，冲正全部落在预扣账期，零死锁 */
async function s3MixedLedger(pool) {
  const users = Array.from({ length: 12 }, (_, i) => `st-m${i}`)
  for (const u of users) await makePro(pool, u)
  const ops = 40 * SCALE
  const expect = new Map()
  const rs = await storm(users.length * ops, async (i) => {
    const u = users[i % users.length]
    const ref = `st-m-${i}`
    const r = await svc(pool, `SELECT reserve_quota($1, 'ai.tokens.monthly', 300, NULL, $2) AS v`, [u, ref])
    if (r.code || r.rows[0]?.v?.ok !== true) return r
    const actual = (i * 37) % 500
    const s = await svc(pool, `SELECT settle_quota($1, $2, '1999-01')`, [ref, actual])
    if (!s.code) expect.set(u, (expect.get(u) || 0) + actual)
    return s
  })
  const sums = await su(pool, `SELECT user_id, sum(amount)::numeric AS s FROM usage_ledger WHERE user_id LIKE 'st-m%' GROUP BY user_id`)
  const wrongPeriod = await su(pool, `SELECT count(*)::int AS n FROM usage_ledger s JOIN usage_ledger r ON r.ref = s.ref AND r.kind = 'reserve'
                                       WHERE s.kind = 'settle' AND s.user_id LIKE 'st-m%' AND s.period <> r.period`)
  const mismatched = sums.filter((r) => Number(r.s) !== (expect.get(r.user_id) || 0)).length
  record('S3 多用户预扣/结算风暴：账本守恒、冲正记回预扣账期', mismatched === 0 && wrongPeriod[0].n === 0 && !errorCodes(rs)['40P01'], {
    transactions: users.length * ops * 2, usersMismatched: mismatched, settleInWrongPeriod: wrongPeriod[0].n, errors: errorCodes(rs),
  })
}

/** S4 每日 / 每月功能额度：并发扣减恰好放行上限，并发精确退还后归零且不为负 */
async function s4DailyQuota(pool) {
  await makePro(pool, 'st-d1')
  const [{ d }] = await su(pool, `SELECT (features->>'ai.requests.daily')::int AS d FROM plans WHERE id = 'plus_monthly'`)
  const n = d + 100
  const rs = await storm(n, () => svc(pool, `SELECT consume_daily_feature_quota('st-d1', 'ai.requests.daily', 'x') AS v`))
  const oks = rs.map((r) => r.rows[0]?.v).filter((v) => v?.ok === true)
  const monthKey = `feature:ai.requests.monthly:st-d1:${oks[0]?.month}`
  const [{ m }] = await su(pool, `SELECT coalesce((SELECT count FROM private.rate_limit_counters WHERE key = $1), 0) AS m`, [monthKey])
  const refunds = await storm(oks.length + 20, (i) => {
    const v = oks[i % oks.length]
    return svc(pool, `SELECT refund_daily_feature_quota('st-d1', 'ai.requests.daily', $1, $2) AS v`, [v.day, v.month])
  })
  const [{ m2 }] = await su(pool, `SELECT coalesce((SELECT count FROM private.rate_limit_counters WHERE key = $1), 0) AS m2`, [monthKey])
  const [{ neg }] = await su(pool, `SELECT count(*)::int AS neg FROM private.rate_limit_counters WHERE count < 0`)
  record('S4 每日额度并发扣减恰好放行上限；并发精确退还归零不为负', oks.length === d && Number(m) === d && Number(m2) === 0 && neg === 0
    && !Object.keys(errorCodes(rs)).length && !Object.keys(errorCodes(refunds)).length, {
    concurrent: n, dailyLimit: d, passed: oks.length, monthCounterAfterConsume: Number(m), monthCounterAfterRefund: Number(m2),
    negativeCounters: neg, errors: { ...errorCodes(rs), ...errorCodes(refunds) },
  })
}

/** S5 免费终身试用：并发扣减恰好 N 次，并发退还不为负 */
async function s5Trial(pool) {
  await su(pool, `INSERT INTO auth.users (sub) VALUES ('st-t1') ON CONFLICT DO NOTHING`)
  const [{ n }] = await su(pool, `SELECT (features->>'ai.trial.total')::int AS n FROM plans WHERE id = 'free'`)
  const rs = await storm(n * 4, () => svc(pool, `SELECT consume_ai_access('st-t1') AS v`))
  const passed = rs.filter((r) => r.rows[0]?.v?.ok === true).length
  const [{ used }] = await su(pool, `SELECT used FROM ai_trial_usage WHERE user_id = 'st-t1'`)
  const rf = await storm(n * 2, () => svc(pool, `SELECT refund_ai_trial('st-t1')`))
  const [{ used: after }] = await su(pool, `SELECT used FROM ai_trial_usage WHERE user_id = 'st-t1'`)
  record('S5 终身试用并发扣减恰好 N 次；并发退还不为负', passed === n && used === n && after === 0
    && !Object.keys(errorCodes(rs)).length && !Object.keys(errorCodes(rf)).length, {
    concurrent: n * 4, trialTotal: n, passed, usedAfterConsume: used, usedAfterRefunds: after,
  })
}

/** S11 一次提问多请求并发：每个提问恰好扣 1 次；扣与退混合并发后，已扣次数与存活登记一致 */
async function s11TurnCharge(pool) {
  await su(pool, `INSERT INTO auth.users (sub) VALUES ('st-c1'), ('st-c2'), ('st-c3') ON CONFLICT DO NOTHING`)
  const used = async (uid) => (await su(pool, `SELECT used FROM ai_trial_usage WHERE user_id = $1`, [uid]))[0]?.used ?? 0
  const charge = (uid, turn) => svc(pool, `SELECT charge_ai_turn($1, $2, 'helper') AS v`, [uid, turn])
  // 5 个提问各 6 个请求同时到达
  const rs = await storm(30, (i) => charge('st-c1', `turn-${i % 5}-0000`))
  const u1 = await used('st-c1')
  // 只剩 1 次时两个提问抢：恰好一个提问通过，被拒的提问没有请求能搭便车
  await su(pool, `INSERT INTO ai_trial_usage (user_id, used) VALUES ('st-c2', 9)`)
  const last = await storm(12, (i) => charge('st-c2', `turn-${i % 2}-0000`))
  const okTurns = new Set(last.flatMap((r, i) => (r.rows[0]?.v?.ok ? [i % 2] : [])))
  const okCount = last.filter((r) => r.rows[0]?.v?.ok).length
  // 扣完立刻退，与同一提问的其它请求交错
  let codes = { ...errorCodes(rs), ...errorCodes(last) }
  await storm(60, async (i) => {
    const r = await charge('st-c3', `turn-${i % 3}-0000`)
    const v = r.rows[0]?.v
    const f = v?.ok && i % 2 ? await svc(pool, `SELECT release_ai_turn('st-c3', $1, 'helper')`, [v.charge_id]) : null
    codes = { ...codes, ...errorCodes(f ? [r, f] : [r]) }
  })
  const [{ n }] = await su(pool, `SELECT count(*)::int AS n FROM private.ai_turn_charges WHERE uid = 'st-c3'`)
  const u3 = await used('st-c3')
  record('S11 一次提问多请求并发只扣 1 次；用完时不能搭便车；扣退交错后账目一致',
    u1 === 5 && okTurns.size === 1 && okCount === 6 && u3 === n && !Object.keys(codes).length, {
      turns: 5, requests: 30, usedAfter: u1, lastTurnsPassed: okTurns.size, lastRequestsPassed: okCount, mixedUsed: u3, mixedCharges: n, errors: codes,
    })
}

/**
 * S6 限流计数清理的死锁（DB_AUDIT F-08 的真并发验证）：
 * 每个事务像 consume_daily_feature_quota 一样连扣两个键（日 + 月），键都已过期 → 每次都在持有行锁时触发清理。
 * 对照组是修复前的清理写法（无 SKIP LOCKED、全表 DELETE），只建在压测库里。
 */
async function s6RateLimitDeadlock(pool) {
  await su(pool, `
    CREATE OR REPLACE FUNCTION public.consume_rate_limit_f08_legacy(p_key text, p_limit integer, p_window_secs integer)
    RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path TO 'private', 'public' AS $f$
    DECLARE v_count INTEGER;
    BEGIN
      INSERT INTO private.rate_limit_counters AS r (key, window_start, count, window_secs)
      VALUES (p_key, now(), 1, p_window_secs)
      ON CONFLICT (key) DO UPDATE SET
        window_start = CASE WHEN r.window_start < now() - make_interval(secs => p_window_secs) THEN now() ELSE r.window_start END,
        count = CASE WHEN r.window_start < now() - make_interval(secs => p_window_secs) THEN 1 ELSE r.count + 1 END,
        window_secs = p_window_secs
      RETURNING count INTO v_count;
      IF random() < 0.05 THEN
        DELETE FROM private.rate_limit_counters WHERE window_start < now() - make_interval(secs => window_secs * 2);
      END IF;
      RETURN v_count <= p_limit;
    END $f$;
    GRANT EXECUTE ON FUNCTION public.consume_rate_limit_f08_legacy(text, integer, integer) TO service_role;`)

  async function run(fn) {
    await su(pool, `DELETE FROM private.rate_limit_counters WHERE key LIKE 'st-rl:%'`)
    await su(pool, `INSERT INTO private.rate_limit_counters (key, window_start, count, window_secs)
                    SELECT 'st-rl:' || g, now() - interval '1 hour', 1, 1 FROM generate_series(1, 400) g`)
    const n = 1500 * SCALE
    const rs = await storm(n, (i) => {
      const a = 1 + ((i * 7919) % 400)
      const b = 1 + ((i * 104729 + 13) % 400)
      return svc(pool, `SELECT ${fn}('st-rl:' || $1, 1000, 1), ${fn}('st-rl:' || $2, 1000, 1)`, [a, b])
    })
    return { n, codes: errorCodes(rs), lat: rs.map((r) => r.ms) }
  }
  const legacy = await run('consume_rate_limit_f08_legacy')
  const current = await run('consume_rate_limit')
  record('S6 限流清理零死锁（F-08 修复后 vs 修复前写法）', !current.codes['40P01'] && !Object.keys(current.codes).length, {
    transactions: current.n,
    current: { errors: current.codes, p99Ms: pct(current.lat, 99), maxMs: pct(current.lat, 100) },
    legacyForComparison: { errors: legacy.codes, p99Ms: pct(legacy.lat, 99), maxMs: pct(legacy.lat, 100) },
  })
}

/** S7 支付回调并发重放：同一订单 16 路并发结算只履约一次；同用户两单并发结算权益叠加两次 */
async function s7Payment(pool) {
  await su(pool, `INSERT INTO auth.users (sub) VALUES ('st-p1'), ('st-p2') ON CONFLICT DO NOTHING`)
  const mk = async (uid) => (await svc(pool, `SELECT create_payment_order($1, 'plus_monthly', 'wechat', 30) AS v`, [uid])).rows[0].v
  const o1 = await mk('st-p1')
  const rs = await storm(16, (i) => svc(pool, `SELECT settle_paid_order($1, 'wechat', $2, $3, '{}'::jsonb) AS v`, [o1.order_id, `wx-${i}`, o1.amount_cents]))
  const okN = rs.filter((r) => r.rows[0]?.v?.ok === true).length
  const [e1] = await su(pool, `SELECT extract(epoch FROM expires_at - now())::int AS secs FROM entitlements WHERE user_id = 'st-p1'`)

  const oa = await mk('st-p2')
  const ob = await mk('st-p2')
  const rs2 = await storm(2, (i) => {
    const o = i ? ob : oa
    return svc(pool, `SELECT settle_paid_order($1, 'wechat', $2, $3, '{}'::jsonb) AS v`, [o.order_id, `wx-b${i}`, o.amount_cents])
  })
  const [e2] = await su(pool, `SELECT extract(epoch FROM expires_at - now())::int AS secs FROM entitlements WHERE user_id = 'st-p2'`)
  const paid = await su(pool, `SELECT count(*)::int AS n FROM orders WHERE user_id = 'st-p2' AND status = 'paid'`)
  const single = e1.secs
  record('S7 支付回调并发重放只履约一次；同用户两单并发结算权益叠加', okN === 1 && paid[0].n === 2
    && Math.abs(e2.secs - 2 * single) < 120 && !Object.keys(errorCodes(rs)).length && !Object.keys(errorCodes(rs2)).length, {
    replays: 16, fulfilled: okN, singleOrderSecs: single, twoOrdersSecs: e2.secs, errors: { ...errorCodes(rs), ...errorCodes(rs2) },
  })
}

/**
 * S8 组分享 key 并发登记（F-02 残余根治，20261208000005）：32 个账号同时公开同一 gid。
 * 不变量：全部公开成功、无报错；key 两两不同；恰好一个账号拿到 key = gid；每个 key 都解析回自己的组。
 */
async function s8PublicGid(pool) {
  const users = Array.from({ length: 32 }, (_, i) => `st-g${i}`)
  for (const u of users) {
    await su(pool, `INSERT INTO auth.users (sub) VALUES ($1) ON CONFLICT DO NOTHING`, [u])
    await su(pool, `INSERT INTO sibling_groups (user_id, id, name) VALUES ($1, 'st-shared-gid', $1)`, [u])
  }
  const rs = await storm(users.length, (i) =>
    asRole(pool, 'authenticated', `UPDATE sibling_groups SET is_public = true WHERE user_id = $1 AND id = 'st-shared-gid'`, [users[i]], users[i]))
  const [{ n }] = await su(pool, `SELECT count(*)::int AS n FROM sibling_groups WHERE id = 'st-shared-gid' AND is_public AND deleted_at IS NULL`)
  const keys = await su(pool, `SELECT user_id, share_key FROM group_share_keys WHERE group_id = 'st-shared-gid'`)
  const distinct = new Set(keys.map((k) => k.share_key)).size
  const plain = keys.filter((k) => k.share_key === 'st-shared-gid').length
  let mismatched = 0
  for (const k of keys) {
    const [{ v }] = await su(pool, `SELECT get_public_group_verified($1) AS v`, [k.share_key])
    if (v?.group?.name !== k.user_id) mismatched++
  }
  record('S8 同一 gid 并发公开：人人成功、key 互不相同且各自解析回本人', n === users.length && keys.length === users.length
    && distinct === users.length && plain === 1 && mismatched === 0 && !Object.keys(errorCodes(rs)).length, {
    contenders: users.length, publicRows: n, keys: keys.length, distinctKeys: distinct, keyEqualsGid: plain,
    mismatched, errors: errorCodes(rs),
  })
}

/**
 * S9 零点翻转 × 并发：额度时钟停在北京 23:59:59.9，发出 160 个并发扣减（两天合计低于每日上限 100 的两倍，且单日不撞线），途中把时钟拨到 00:00:00.1。
 * 不变量：每个请求返回的 day 恰好是它计入的键；两天的计数之和 = 放行数；按返回值并发退还后全部归零。
 * 对照：同样场景用旧式「退还时重新算今天」统计会有多少次退错日子。
 */
async function s9MidnightFlip(pool) {
  await makePro(pool, 'st-z1')
  await setClock(pool, '2026-12-31T15:59:59.9Z')
  const n = 160
  let flipped = false
  const rs = await storm(n, async (i) => {
    if (i === Math.floor(n / 2) && !flipped) {
      flipped = true
      await setClock(pool, '2026-12-31T16:00:00.1Z')
    }
    return svc(pool, `SELECT consume_daily_feature_quota('st-z1', 'ai.requests.daily', 'x') AS v`)
  })
  const oks = rs.map((r) => r.rows[0]?.v).filter((v) => v?.ok === true)
  const byDay = oks.reduce((m, v) => ((m[v.day] = (m[v.day] || 0) + 1), m), {})
  const counters = Object.fromEntries((await su(pool, `SELECT key, count FROM private.rate_limit_counters WHERE key LIKE 'feature:ai.requests.%:st-z1:%'`))
    .map((r) => [r.key, r.count]))
  const consistent = oks.every(v => v.day.slice(0,7) === v.month) && Object.entries(byDay).every(([day, c]) =>
    counters[`feature:ai.requests.daily:st-z1:${day}`] === c && counters[`feature:ai.requests.monthly:st-z1:${day.slice(0, 7)}`] === c)
  // 退还发生在零点之后（时钟已翻到新一天）
  const legacyWouldMisplace = oks.filter((v) => v.day !== '2027-01-01').length
  const rf = await storm(oks.length, (i) =>
    svc(pool, `SELECT refund_daily_feature_quota('st-z1', 'ai.requests.daily', $1, $2) AS v`, [oks[i].day, oks[i].month]))
  const [{ left }] = await su(pool, `SELECT coalesce(sum(count), 0)::int AS left FROM private.rate_limit_counters WHERE key LIKE 'feature:ai.requests.%:st-z1:%'`)
  await setClock(pool, null)
  record('S9 零点翻转期间并发扣减/退还：键与返回值一致，退还全部归位', consistent && left === 0 && Object.keys(byDay).length === 2
    && !Object.keys(errorCodes(rs)).length && !Object.keys(errorCodes(rf)).length, {
    concurrent: n, passedByDay: byDay, countersAfterConsume: counters, countersLeftAfterRefund: left,
    legacyRefundWouldHitWrongDay: legacyWouldMisplace, errors: { ...errorCodes(rs), ...errorCodes(rf) },
  })
}

/** S10 锁等待画像：同一账号 200 个并发预扣（咨询锁串行）期间采样 pg_stat_activity 的锁等待 */
async function s10LockWait(pool) {
  await makePro(pool, 'st-w1')
  const sampler = new pg.Pool({ connectionString: pool.options.connectionString, max: 1 })
  let maxWaiting = 0
  let samples = 0
  let stop = false
  const sampling = (async () => {
    while (!stop) {
      const r = await sampler.query(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`)
      maxWaiting = Math.max(maxWaiting, r.rows[0].n)
      samples++
      await new Promise((ok) => setTimeout(ok, 5))
    }
  })()
  const n = 200 * SCALE
  const rs = await storm(n, (i) => svc(pool, `SELECT reserve_quota('st-w1', 'ai.tokens.monthly', 1, 'stress-w', $1) AS v`, [`st-w-${i}`]))
  stop = true
  await sampling
  await sampler.end()
  const lat = rs.map((r) => r.ms)
  record('S10 同账号热点预扣：锁等待可观测、无超时 / 死锁', !Object.keys(errorCodes(rs)).length, {
    concurrent: n, poolSize: POOL_SIZE, maxSessionsWaitingOnLock: maxWaiting, samples,
    latencyMs: { p50: pct(lat, 50), p95: pct(lat, 95), p99: pct(lat, 99), max: pct(lat, 100) }, errors: errorCodes(rs),
  })
}

// ── 主流程 ─────────────────────────────────────────────────────────────

const cursorFile = '20261229000011_sync_cursor_indexes.sql'
const loadTest = process.argv.includes('--sync-load')
const capacity = process.argv.includes('--capacity')
if ((loadTest || capacity) && process.env.ULINK_PG_URL) throw Error('容量测试只能使用内置隔离库')
const db = await startDatabase()
const pool = new pg.Pool({ connectionString: db.url, max: POOL_SIZE })
try {
  const t0 = performance.now()
  const info = await replay(pool)
  console.log(`[pg-stress] PostgreSQL ${info.version}，${info.migrations} 个迁移回放完成（${Math.round(performance.now() - t0)}ms），连接池 ${POOL_SIZE}，规模 ×${SCALE}\n`)
  const runLoad = async pool => {
    const { runSyncLoad } = await import('./sync-load.mjs')
    await runSyncLoad({ pool, asRole, record, pct, ddl: readFileSync(resolve(MIGRATIONS, cursorFile),'utf8') })
  }
  for (const s of loadTest ? [runLoad] : capacity ? [capacityTest] : [s1ReserveDoubleSpend, s2SettleIdempotent, s3MixedLedger, s4DailyQuota, s5Trial, s6RateLimitDeadlock,
    s7Payment, s8PublicGid, s9MidnightFlip, s10LockWait, s11TurnCharge]) {
    try {
      await s(pool)
    } catch (e) {
      record(`${s.name} 执行异常`, false, { error: e.message })
    }
  }
  const out = resolve(ROOT, 'node_modules/.cache/ulink-pg')
  mkdirSync(out, { recursive: true })
  const report = loadTest ? (Number(process.env.LV_LOAD_SECONDS) > 3600 ? 'sync-endurance' : 'sync-load') : capacity ? (process.argv.includes('--http') ? 'capacity-http' : 'capacity') : 'stress-report'
  writeFileSync(join(out, report + '.json'), JSON.stringify({ at: new Date().toISOString(), ...info, scale: SCALE, results }, null, 2))
  console.log(`\n[pg-stress] ${results.length - failed}/${results.length} 项通过；报告 ${out}/${report}.json`)
} finally {
  await pool.end().catch(() => {})
  await db.stop()
}
// 不用 process.exit：embedded-postgres 注册了退出钩子，强制退出会跳过它（并打印告警）
process.exitCode = failed ? 1 : 0

// 所有用户先同时提交到应用层队列。限制连接池等待者，避免十万次 Array.shift() 掩盖数据库延迟。
async function capacityTest(pool) {
  const size = 100000
  await pool.query(`INSERT INTO bookmarks(user_id,id,title,url)
    SELECT 'vu-'||n, 'bookmark-'||n, 'case-'||n, 'https://example.invalid/'||n
    FROM generate_series(1,${size}) n`)
  await pool.query('ANALYZE bookmarks')
  if (process.argv.includes('--http')) {
    const { httpBurst } = await import('./capacity-http.mjs')
    const total = size
    const result = await httpBurst(total, POOL_SIZE, n => asRole(pool, 'authenticated', n%10
      ? 'SELECT user_id,id,title FROM bookmarks WHERE user_id=$1 ORDER BY updated_at,id LIMIT 1000'
      : 'UPDATE bookmarks SET title=$2 WHERE user_id=$1 AND id=$3 RETURNING user_id,id,title',
    n%10 ? ['vu-'+n] : ['vu-'+n, 'http-'+total, 'bookmark-'+n], 'vu-'+n))
    const { latencies, queue, service, ...facts } = result
    const verified = Number((await pool.query('SELECT count(*) AS n FROM bookmarks WHERE title=$1',['http-' + total])).rows[0].n)
    record('本机 HTTP/2 突发', verified === total/10 && latencies.length === total, {
      ...facts, total, verified, tps: Math.round(total*1000/facts.elapsedMs), p50: pct(latencies,50),
      p95: pct(latencies,95), p99: pct(latencies,99), over5s: latencies.filter(t => t>5000).length,
      queueP95: pct(queue,95), serviceP95: pct(service,95),
    })
    return
  }
  for (const total of [1000, 10000, size]) {
    const users = Array.from({length: total}, (_, i) => i + 1)
    const latency = [], waits = [], service = [], errors = {}
    let next = 0
    const start = performance.now()
    async function worker() {
      while (next < total) {
        const n = users[next++]
        const uid = 'vu-' + n
        waits.push(performance.now() - start)
        const r = await asRole(pool, 'authenticated', n % 10 === 0
          ? 'UPDATE bookmarks SET title=$2 WHERE user_id=$1 AND id=$3 RETURNING user_id,id,title'
          : 'SELECT user_id,id,title FROM bookmarks WHERE user_id=$1 ORDER BY updated_at,id LIMIT 1000',
        n % 10 === 0 ? [uid, 'changed-' + total, 'bookmark-' + n] : [uid], uid)
        latency.push(performance.now() - start)
        service.push(r.ms)
        const row = r.rows[0]
        if (r.code || r.rows.length !== 1 || row?.user_id !== uid || row.id !== 'bookmark-' + n ||
          row.title !== (n % 10 === 0 ? 'changed-' + total : 'case-' + n)) {
          const key = r.code || 'MISMATCH'
          errors[key] = (errors[key] || 0) + 1
        }
      }
    }
    await Promise.all(Array.from({length: POOL_SIZE}, worker))
    const duration = performance.now() - start
    const verified = Number((await pool.query('SELECT count(*) AS n FROM bookmarks WHERE title=$1',['changed-' + total])).rows[0].n)
    record('并发突发 ' + total, latency.length === total && !Object.keys(errors).length && verified === total/10,
      { total, connections: POOL_SIZE, durationMs: Math.round(duration), tps: Math.round(total*1000/duration),
        p50: pct(latency,50), p95: pct(latency,95), p99: pct(latency,99), over5s: latency.filter(t => t>5000).length,
        queueP95: pct(waits,95), serviceP95: pct(service,95), verified, errors })
    if (Object.keys(errors).length) break
  }
}
