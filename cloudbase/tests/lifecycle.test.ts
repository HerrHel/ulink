/**
 * 账号与数据生命周期：注销清理是否覆盖每张带用户归属的表、每日备份是否覆盖每张业务表、
 * 旧身份认领、迁移链能否从零重建生产配置，以及 PGlite 单连接测不了的加锁序（静态断言）。
 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, ok, openDb, rpc, run, su } from './harness'

let db: PGlite
type J = Record<string, unknown>
const svc = <T = J>(call: string, params: unknown[] = []) => rpc<T>(db, 'service_role', null, call, params)

beforeAll(async () => { db = await openDb() })
afterAll(async () => { await db?.close() })

/** 所有带用户归属列的表（public + private），以及归属列名 */
async function ownedTables(): Promise<{ t: string; col: string }[]> {
  return su(db, `
    SELECT table_schema || '.' || table_name AS t, column_name AS col
      FROM information_schema.columns
     WHERE table_schema IN ('public','private') AND column_name IN ('user_id','uid','cb_sub')
       AND table_name NOT LIKE '\\_%'
     ORDER BY 1`)
}

async function seedEverything(uid: string) {
  await makeUser(db, uid)
  await ok(db, 'authenticated', uid, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'b', 't', 'u')`, [uid])
  await ok(db, 'authenticated', uid, `INSERT INTO categories (user_id, id, name) VALUES ($1, 'c', 'n')`, [uid])
  await ok(db, 'authenticated', uid, `INSERT INTO sibling_groups (user_id, id, name) VALUES ($1, 'g', 'n')`, [uid])
  await ok(db, 'authenticated', uid, `INSERT INTO custom_attributes (user_id, id, name) VALUES ($1, 'a', 'n')`, [uid])
  await ok(db, 'authenticated', uid, `INSERT INTO data_history (user_id, item_id, item_type, data) VALUES ($1, 'b', 'bookmark', '{}')`, [uid])
  await ok(db, 'authenticated', uid, `INSERT INTO link_check_history (user_id, bookmark_id, url) VALUES ($1, 'b', 'u')`, [uid])
  await ok(db, 'authenticated', uid, `INSERT INTO user_security (user_id, master_canary) VALUES ($1, '{}')`, [uid])
  await rpc(db, 'authenticated', uid, `upsert_public_category_share('c')`)
  await rpc(db, 'authenticated', uid, `set_my_timezone('Europe/Paris', true)`)
  await rpc(db, 'authenticated', uid, `audit_log_event('login', NULL, NULL, NULL)`)
  await su(db, `INSERT INTO error_logs (user_id, message) VALUES ($1, 'e')`, [uid])
  await su(db, `INSERT INTO entitlements (user_id, plan_id, expires_at) VALUES ($1, 'plus_monthly', now() + interval '30 days')`, [uid])
  await svc(`record_usage($1, 'ai.chars', 10, 'r', '2099-01')`, [uid])
  await su(db, `INSERT INTO ai_trial_usage (user_id, used) VALUES ($1, 3)`, [uid])
  await rpc(db, 'authenticated', uid, `ai_sync_push($1::jsonb, $2::jsonb)`, [
    JSON.stringify([{ id: 's-' + uid, title: 'T', turns: [{ id: 't1', role: 'user', content: 'hi', timestamp: 1 }], createdAt: 1, updatedAt: 1 }]),
    JSON.stringify({ version: 1, entries: [{ id: 'm-' + uid, kind: 'explicit', text: 'pref', createdAt: 1, updatedAt: 1 }], tombstones: [], clearedAt: 0, updatedAt: 1 }),
  ])
  // 20261209000004：开放 API 令牌（注销后令牌必须一并删除，否则注销后仍可访问 API）
  await su(db, `INSERT INTO private.api_tokens (user_id, token_hash, token_prefix, expires_at) VALUES ($1, encode(sha256(convert_to($1 || '-tok','UTF8')),'hex'), 'ulk_test', now() + interval '1 day')`, [uid])
  // 20261210000001：扩展「保存网站密码」的同意记录
  await rpc(db, 'authenticated', uid, `record_my_ext_consent('site_credentials', true, '2026-12-10', '2.1.0')`)
  // 20261230000002：按天记录的来访
  await rpc(db, 'authenticated', uid, `record_my_active_day()`)
  // 20270102000002：登录时提交的反馈与回信
  const [fb] = await su<{ id: string }>(db, `INSERT INTO feedback_messages (message, contact) VALUES ('反馈', md5($1)) RETURNING id`, [uid])
  await svc(`link_feedback($1, $2)`, [fb.id, uid])
  await svc(`add_feedback_image($1, 1, 'image/png', 'iVBORw0K')`, [fb.id])
  // 20270102000006：要求其他设备清除本机数据的标记
  await rpc(db, 'authenticated', uid, `request_my_device_wipe(ARRAY['device-0000000001'])`)
  await svc(`consume_daily_feature_quota($1, 'linkcheck.daily', 'x')`, [uid])
  await su(db, `INSERT INTO private.deep_quota_refunds (job_id, uid) VALUES ('job-' || $1, $1)`, [uid])
  await su(db, `INSERT INTO legacy_identity_map (legacy_uuid, email, cb_sub) VALUES ('legacy-' || $1, $1 || '@x.test', $1)`, [uid])
  await su(db, `INSERT INTO private.ai_turn_charges (uid, turn_id, tier) VALUES ($1, 't', 'pro')`, [uid])
  await su(db, `INSERT INTO vault_sync (user_id, kid) VALUES ($1, 'k')`, [uid])
  const o = await svc(`create_payment_order($1, 'plus_monthly', 'wechat', 30)`, [uid])
  await svc(`attach_pay_payload($1, '{"qrCode":"weixin://x"}', NULL)`, [o.order_id])
}

describe('注销 purge_user_data', () => {
  const UID = 'purge-me'
  beforeAll(async () => {
    await seedEverything(UID)
    await seedEverything('keep-me')
    await svc(`purge_user_data($1)`, [UID])
    // 备份分批清理完，队列里的账号标识也随之删除
    expect(await svc(`purge_backup_step($1, 60000)`, [UID])).toEqual({ more: false })
  })

  it('订单保留但去标识化，且清掉支付载荷', async () => {
    const rows = await su<{ user_id: string; pay_payload: unknown }>(db, `SELECT user_id, pay_payload FROM orders WHERE user_id LIKE 'deleted:%'`)
    expect(rows).toHaveLength(1)
    expect(rows[0].pay_payload).toBeNull()
    expect(rows[0].user_id).not.toContain(UID)
  })

  it('AI 试用：只留哈希与已用次数，重新登录后接着算，满 1 年删除', async () => {
    const kept = () => su(db, `SELECT uid_hash, used FROM private.ai_trial_kept`)
    const [row] = await kept() as { uid_hash: string; used: number }[]
    expect(row.used).toBe(3)
    expect(row.uid_hash).toMatch(/^[0-9a-f]{64}$/)

    await makeUser(db, 'back-again')
    await su(db, `INSERT INTO ai_trial_usage (user_id, used, limit_floor) VALUES ('back-again', 11, 12)`)
    await svc(`purge_user_data('back-again')`)
    expect(await su(db, `SELECT 1 FROM ai_trial_usage WHERE user_id = 'back-again'`)).toEqual([])
    // 账号还处于已注销状态时不给用；运营撤销登记后，展示与扣次都接着原来的 11 / 12
    expect(await svc(`consume_ai_access('back-again')`)).toMatchObject({ ok: false, reason: 'banned' })
    const reopen = () => su(db, `DELETE FROM private.closed_accounts WHERE uid_hash = private.uid_hash('back-again')`)
    await reopen()
    expect(await rpc(db, 'authenticated', 'back-again', `my_ai_access()`)).toMatchObject({ used: 11, limit: 12, remaining: 1 })
    expect(await svc(`consume_ai_access('back-again')`)).toMatchObject({ ok: true, used: 12 })
    expect(await svc(`consume_ai_access('back-again')`)).toMatchObject({ ok: false, reason: 'trial_exhausted' })
    // 再注销一次也不会变少
    await svc(`purge_user_data('back-again')`)
    await reopen()
    expect(await svc(`consume_ai_access('back-again')`)).toMatchObject({ ok: false, reason: 'trial_exhausted' })

    await su(db, `UPDATE private.ai_trial_kept SET kept_at = now() - interval '366 days' WHERE used = 12`)
    await svc(`cleanup_expired_data(365, 0)`)
    expect(await kept()).toHaveLength(1)
  })

  it('未登记豁免的表里不再有该用户任何一行', async () => {
    // 有意保留：orders（法定留存，已去标识化）
    const EXEMPT = new Set(['public.orders'])
    const leftovers: string[] = []
    for (const { t, col } of await ownedTables()) {
      if (EXEMPT.has(t)) continue
      const rows = await su(db, `SELECT 1 FROM ${t} WHERE ${col} = $1 LIMIT 1`, [UID])
      if (rows.length) leftovers.push(t)
    }
    // 刻意写成快照：再有新表漏清会立刻变红（F-06 的 ai_trial_usage / user_quota_tz 已于 20261201000007 补上）
    expect(leftovers.sort()).toEqual([])
  })

  it('限流计数器按键清理，不误伤其他用户', async () => {
    expect(await su(db, `SELECT key FROM private.rate_limit_counters WHERE key LIKE '%' || $1 || '%'`, [UID])).toEqual([])
    expect((await su(db, `SELECT 1 FROM private.rate_limit_counters WHERE key LIKE '%keep-me%'`)).length).toBeGreaterThan(0)
  })

  it('[F-06] uid 互为子串时，清理不删另一个账号的额度计数（20261201000007）', async () => {
    await makeUser(db, 'abc'); await makeUser(db, 'xabcx')
    await svc(`consume_daily_feature_quota('xabcx', 'linkcheck.daily', 'x')`)
    await svc(`purge_user_data('abc')`)
    expect((await su(db, `SELECT 1 FROM private.rate_limit_counters WHERE key LIKE '%:xabcx:%'`)).length).toBe(1)
  })

  it('其他用户的数据原封不动', async () => {
    for (const t of ['bookmarks', 'sibling_groups', 'categories', 'entitlements', 'user_security']) {
      expect((await su(db, `SELECT 1 FROM ${t} WHERE user_id = 'keep-me'`)).length, t).toBeGreaterThan(0)
    }
  })

  it('备份快照里该用户的行分批抹掉：每批至少一份，记住进度，清完出队', async () => {
    await seedEverything('in-backup')
    await svc(`fn_create_db_backup(30)`)
    await su(db, `INSERT INTO db_backup (day, bytes, row_counts, payload)
      SELECT day - n, bytes, row_counts, payload FROM (SELECT * FROM db_backup ORDER BY day DESC LIMIT 1) b, generate_series(1, 2) n
      ON CONFLICT (day) DO UPDATE SET payload = EXCLUDED.payload`)
    const total = (await su(db, `SELECT 1 FROM db_backup`)).length
    const holding = async () => (await su(db, `SELECT 1 FROM db_backup WHERE payload::text LIKE '%"in-backup"%'`)).length
    const before = await su<{ p: Record<string, unknown[]> }>(db, `SELECT payload->'tables' AS p FROM db_backup ORDER BY day DESC LIMIT 1`)
    expect(await holding()).toBeGreaterThanOrEqual(3)

    await svc(`purge_user_data('in-backup')`)
    expect((await holding())).toBeGreaterThanOrEqual(3) // 注销本身不碰备份
    let steps = 1
    while ((await svc(`purge_backup_step('in-backup', 0)`)).more) expect(++steps).toBeLessThan(50)
    expect(steps).toBe(total + 1)
    expect(await holding()).toBe(0)
    expect(await su(db, `SELECT day FROM db_backup WHERE row_counts IS DISTINCT FROM payload->'row_counts'
      OR bytes <> length(payload::text) OR EXISTS (
        SELECT FROM jsonb_each(payload->'tables') a(k,v)
        WHERE (row_counts->>k)::int IS DISTINCT FROM jsonb_array_length(v))`)).toEqual([])
    expect(await su(db, `SELECT 1 FROM private.backup_purge_queue WHERE user_id = 'in-backup'`)).toEqual([])

    // 别人的行一条不少、顺序不变
    const after = await su<{ p: Record<string, unknown[]> }>(db, `SELECT payload->'tables' AS p FROM db_backup ORDER BY day DESC LIMIT 1`)
    const mine = (r: unknown) => ['user_id', 'uid', 'cb_sub'].some((k) => (r as Record<string, unknown>)[k] === 'in-backup')
    for (const [t, rows] of Object.entries(before[0].p)) expect(after[0].p[t], t).toEqual(rows.filter((r) => !mine(r)))
  })

  it('每日任务不指定账号时按排队先后清；普通用户不能调用', async () => {
    while ((await svc(`purge_backup_step()`)).more);
    expect(await su(db, `SELECT 1 FROM private.backup_purge_queue`)).toEqual([])
    expect((await run(db, 'authenticated', 'keep-me', `SELECT purge_backup_step('x')`)).error).toBeTruthy()
  })
})

describe('注销后的账号', () => {
  const closed = (uid: string) => rpc(db, 'authenticated', uid, 'my_account_closed()')
  const bookmark = (uid: string) => run(db, 'authenticated', uid, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ($1, 'again', 't', 'u') ON CONFLICT (user_id, id) DO UPDATE SET title = 't'`, [uid])
  const ban = async (uid: string) => (await su<{ b: boolean }>(db, `SELECT private.is_banned($1) AS b`, [uid]))[0].b

  it('其他设备拿着旧登录态不能把数据传回来，别的账号不受影响', async () => {
    await seedEverything('closed-1')
    expect(await closed('closed-1')).toBe(false)
    await svc(`purge_user_data('closed-1')`)
    expect(await closed('closed-1')).toBe(true)
    expect((await bookmark('closed-1')).error?.message).toContain('account_closed')
    for (const [sql] of [
      [`INSERT INTO sibling_groups (user_id, id, name) VALUES ('closed-1', 'g', 'n')`],
      [`INSERT INTO categories (user_id, id, name) VALUES ('closed-1', 'c', 'n')`],
      [`INSERT INTO custom_attributes (user_id, id, name) VALUES ('closed-1', 'a', 'n')`],
      [`INSERT INTO data_history (user_id, item_id, item_type, data) VALUES ('closed-1', 'b', 'bookmark', '{}')`],
      [`INSERT INTO user_security (user_id, master_canary) VALUES ('closed-1', '{}')`],
      [`SELECT record_my_ext_consent('site_credentials', true, '1', '1')`],
      [`SELECT record_my_active_day()`],
      [`SELECT request_my_device_wipe(ARRAY['device-0000000001'])`],
    ]) expect((await run(db, 'authenticated', 'closed-1', sql)).error?.message, sql).toContain('account_closed')
    expect(await closed('keep-me')).toBe(false)
    expect((await bookmark('keep-me')).error).toBeNull()
  })

  it('登录时提交的反馈连原文一起删；注销后再提交的不再关联账号', async () => {
    await seedEverything('closed-fb')
    const left = async (uid: string) => (await su<{ n: number }>(db, `SELECT count(*)::int AS n FROM feedback_messages WHERE contact = md5($1)`, [uid]))[0].n
    expect(await left('closed-fb')).toBe(1)
    await svc(`purge_user_data('closed-fb')`)
    expect(await left('closed-fb')).toBe(0)
    expect(await left('keep-me')).toBe(1)
    const shots = async () => (await su<{ u: string }>(db, `SELECT user_id AS u FROM private.feedback_images WHERE user_id IN ('closed-fb', 'keep-me')`)).map((r) => r.u)
    expect(await shots()).toEqual(['keep-me'])
    await su(db, `UPDATE private.feedback_images SET created_at = now() - interval '91 days' WHERE user_id = 'keep-me'`)
    await svc(`cleanup_expired_data(365, 0)`)
    expect(await shots()).toEqual([])
    const [fb] = await su<{ id: string }>(db, `INSERT INTO feedback_messages (message) VALUES ('再来一条') RETURNING id`)
    expect(await svc(`link_feedback($1, 'closed-fb')`, [fb.id])).toBe(false)
    expect(await su(db, `SELECT 1 FROM private.feedback_threads WHERE user_id = 'closed-fb'`)).toEqual([])
  })

  it('下单、兑换、AI 都不放行，兑换码不消耗，用量记录不会重新长出来', async () => {
    await seedEverything('closed-2')
    await svc(`purge_user_data('closed-2')`)
    await svc(`purge_backup_step('closed-2', 60000)`)
    await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key)
                  VALUES ('rc-closed', 'unassigned', 'plus_monthly', 0, 'redeem', 'pending', 'CLOSED-01')`)
    const order = await run(db, 'service_role', null, `SELECT create_payment_order('closed-2', 'plus_monthly', 'wechat', 30)`)
    // 以 account_banned 开头：pay 云函数据此回 403，而不是「服务繁忙」
    expect(order.error?.message).toContain('account_banned')
    expect(await svc(`redeem_code('CLOSED-01', 'closed-2')`)).toMatchObject({ ok: false, reason: 'banned' })
    expect(await su(db, `SELECT status FROM orders WHERE id = 'rc-closed'`)).toEqual([{ status: 'pending' }])
    expect(await svc(`charge_ai_turn('closed-2', 't1', 'question', 'f')`)).toMatchObject({ ok: false, reason: 'banned' })
    for (const { t, col } of await ownedTables()) {
      expect(await su(db, `SELECT 1 FROM ${t} WHERE ${col} = 'closed-2' LIMIT 1`), t).toEqual([])
    }
    // 没注销的账号照常
    expect((await run(db, 'service_role', null, `SELECT create_payment_order('keep-me', 'plus_monthly', 'wechat', 30)`)).error).toBeNull()
  })

  it('每张用户能写的归属表都装了拦截', async () => {
    const rows = await su<{ t: string }>(db, `
      SELECT DISTINCT table_name AS t FROM information_schema.columns c
       WHERE table_schema = 'public' AND column_name = 'user_id'
         AND has_table_privilege('authenticated', format('%I.%I', table_schema, table_name), 'INSERT')
         AND NOT EXISTS (SELECT 1 FROM pg_trigger g WHERE g.tgname = 'aa_reject_closed_account'
                          AND g.tgrelid = format('%I.%I', table_schema, table_name)::regclass)`)
    expect(rows.map((r) => r.t)).toEqual([])
  })

  it('注销不能用来解封：只留封禁截止时间，到期后清掉', async () => {
    await seedEverything('banned-1')
    await su(db, `UPDATE user_security SET banned_until = now() + interval '9 days' WHERE user_id = 'banned-1'`)
    await svc(`purge_user_data('banned-1')`)
    expect(await ban('banned-1')).toBe(true)
    expect(await su(db, `SELECT master_canary, vault_canary FROM user_security WHERE user_id = 'banned-1'`)).toEqual([{ master_canary: null, vault_canary: null }])
    expect(await su(db, `SELECT 1 FROM vault_sync WHERE user_id = 'banned-1'`)).toEqual([])
    // 留下的那一行本人也改不了
    expect((await run(db, 'authenticated', 'banned-1', `UPDATE user_security SET master_canary = '{}' WHERE user_id = 'banned-1'`)).error?.message).toContain('account_closed')
    await svc(`cleanup_expired_data(365, 0)`)
    expect(await ban('banned-1')).toBe(true)
    await su(db, `UPDATE user_security SET banned_until = now() - interval '1 day' WHERE user_id = 'banned-1'`)
    await svc(`cleanup_expired_data(365, 0)`)
    expect(await su(db, `SELECT 1 FROM user_security WHERE user_id = 'banned-1'`)).toEqual([])
    expect((await su(db, `SELECT 1 FROM user_security WHERE user_id = 'keep-me'`)).length).toBe(1)
  })

  it('登记只存哈希，满 1 年删除', async () => {
    const rows = () => su<{ uid_hash: string }>(db, `SELECT uid_hash FROM private.closed_accounts WHERE uid_hash = private.uid_hash('closed-1')`)
    expect((await rows())[0].uid_hash).toMatch(/^[0-9a-f]{64}$/)
    await su(db, `UPDATE private.closed_accounts SET closed_at = now() - interval '366 days' WHERE uid_hash = private.uid_hash('closed-1')`)
    await svc(`cleanup_expired_data(365, 0)`)
    expect(await rows()).toEqual([])
  })
})

describe('每日备份 fn_dump_all_tables 覆盖面', () => {
  it('[F-05] 每张 public 业务表都进快照（db_backup 自身除外，20261201000007）', async () => {
    const dump = await svc<{ tables: Record<string, unknown> }>(`fn_dump_all_tables()`)
    const all = await su<{ t: string }>(db, `
      SELECT c.relname AS t FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND c.relname NOT IN ('db_backup')`)
    const missing = all.map((r) => r.t).filter((t) => !(t in dump.tables)).sort()
    expect(missing).toEqual([])
  })

  it('快照行数统计与表实际行数一致（jsonb 编码往返不丢行）', async () => {
    const dump = await svc<{ tables: Record<string, unknown[]>; row_counts: Record<string, number> }>(`fn_dump_all_tables()`)
    for (const [t, n] of Object.entries(dump.row_counts)) {
      const [r] = await su<{ n: string }>(db, `SELECT count(*) AS n FROM public.${t}`)
      expect(Number(r.n), t).toBe(n)
    }
  })

  it('快照可按 jsonb_populate_recordset 原样灌回（恢复脚本的前提）', async () => {
    const dump = await svc<{ tables: Record<string, unknown[]> }>(`fn_dump_all_tables()`)
    for (const t of ['bookmarks', 'orders', 'entitlements', 'sibling_groups']) {
      const r = await run(db, 'postgres', null,
        `SELECT count(*) AS n FROM jsonb_populate_recordset(NULL::public.${t}, $1::jsonb)`, [JSON.stringify(dump.tables[t])])
      expect(r.error, t).toBeNull()
    }
  })
})

describe('旧身份认领 claim_legacy_identity', () => {
  it('按邮箱（大小写不敏感）认领一次，搬走旧 uuid 名下的数据；重复认领短路', async () => {
    await su(db, `INSERT INTO legacy_identity_map (legacy_uuid, email) VALUES ('old-uuid-1', 'Legacy@Example.test')`)
    await su(db, `INSERT INTO bookmarks (user_id, id, title, url) VALUES ('old-uuid-1', 'lb', 't', 'u')`)
    await makeUser(db, 'new-sub-1')
    const r = await ok<{ v: J }>(db, 'authenticated', 'new-sub-1', `SELECT claim_legacy_identity() AS v`, [], { email: 'legacy@example.test' })
    expect(r[0].v.claimed).toBe(true)
    expect(await su(db, `SELECT user_id FROM bookmarks WHERE id = 'lb'`)).toEqual([{ user_id: 'new-sub-1' }])
    const again = await ok<{ v: J }>(db, 'authenticated', 'new-sub-1', `SELECT claim_legacy_identity() AS v`, [], { email: 'legacy@example.test' })
    expect(again[0].v.reason).toBe('already_claimed')
  })

  it('已被认领的映射不能被另一个同邮箱账号再认领', async () => {
    await makeUser(db, 'new-sub-2')
    const r = await ok<{ v: J }>(db, 'authenticated', 'new-sub-2', `SELECT claim_legacy_identity() AS v`, [], { email: 'legacy@example.test' })
    expect(r[0].v.reason).toBe('no_pending_mapping')
  })

  it('没有 email claim 直接拒绝', async () => {
    const r = await run(db, 'authenticated', 'new-sub-3', `SELECT claim_legacy_identity()`)
    expect(r.error?.code).toBe('28000')
  })
})

describe('迁移链可重建性', () => {
  it('[F-07] 从零回放后 plans 与线上一致（月付 ¥15 / 季付 ¥36 / 年付 ¥108，20261201000008）', async () => {
    // 以后改价一律写迁移；控制台手改会让线上与迁移链再次漂移
    const rows = await su<{ id: string; price_cents: number }>(db, `SELECT id, price_cents FROM plans WHERE active AND price_cents > 0 ORDER BY price_cents`)
    expect(rows).toEqual([
      { id: 'plus_monthly', price_cents: 1500 },
      { id: 'pro_quarterly', price_cents: 3600 },
      { id: 'plus_yearly', price_cents: 10800 },
    ])
  })

  it('plans.features 不含被约束禁止的分享类开关', async () => {
    const r = await run(db, 'postgres', null, `UPDATE plans SET features = features || '{"share.max": 1}' WHERE id = 'free'`)
    expect(r.error?.code).toBe('23514')
  })
})

describe('加锁序与并发（静态断言：PGlite 单连接测不了真并发）', () => {
  async function body(fn: string): Promise<string> {
    const [r] = await su<{ src: string }>(db, `SELECT prosrc AS src FROM pg_proc WHERE proname = $1 AND pronamespace = 'public'::regnamespace`, [fn])
    return r.src
  }

  it('结算 / 退款 / 兑换都先 FOR UPDATE 锁订单行，再写 entitlements（全局一致的 orders → entitlements 顺序）', async () => {
    for (const fn of ['settle_paid_order', 'mark_order_refunded', 'redeem_code']) {
      const src = await body(fn)
      const lockAt = src.search(/FROM public\.orders[\s\S]{0,120}FOR UPDATE/i)
      const entAt = src.search(/(INSERT INTO|UPDATE) public\.entitlements/i)
      expect(lockAt, fn).toBeGreaterThanOrEqual(0)
      expect(entAt, fn).toBeGreaterThan(lockAt)
    }
  })

  it('reserve_quota 在读余额之前取 (uid, metric, period) 事务级咨询锁', async () => {
    const src = await body('reserve_quota')
    expect(src.search(/pg_advisory_xact_lock/)).toBeLessThan(src.search(/sum\(amount\)/))
  })

  it('[F-08] consume_rate_limit 的概率清理不在持有本行锁时等待别人（SKIP LOCKED，20261201000009）', async () => {
    // 事务 T1 刚 upsert 了 key A（持锁）、T2 刚 upsert 了 key B；两者各自抽中 5% 清理时，
    // 不跳过被锁行的 DELETE 会等待对方 → 互等死锁（PG 检出后随机杀一个，调用方 500）。
    const src = await body('consume_rate_limit')
    expect(src).toMatch(/FOR UPDATE SKIP LOCKED/i)
    expect(src).toMatch(/LIMIT \d+/)
  })

  it('consume_ai_access 用单条 INSERT … ON CONFLICT … WHERE 原子扣减，不先读后写', async () => {
    const src = await body('consume_ai_access')
    expect(src).toMatch(/ON CONFLICT \(user_id\) DO UPDATE[\s\S]*WHERE t\.used < v_limit/)
    expect(src).not.toMatch(/SELECT used INTO/i)
  })
})

describe('其他已登记的低危项', () => {
  it('[F-11] 新建即公开（INSERT is_public=true）也写审计（20261201000006）', async () => {
    await makeUser(db, 'aud-1')
    await ok(db, 'authenticated', 'aud-1', `INSERT INTO sibling_groups (user_id, id, name, is_public) VALUES ($1, 'g-aud', 'n', true)`, ['aud-1'])
    expect((await su(db, `SELECT 1 FROM audit_log WHERE uid = 'aud-1' AND action = 'share_on'`)).length).toBe(1)
  })

  it('[F-12] 普通用户不能探测他人的封禁状态 / 全局迁移统计（20261201000006）', async () => {
    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ('victim-ban', now() + interval '3 days') ON CONFLICT DO NOTHING`)
    for (const call of [`fn_assert_not_banned('victim-ban')`, `legacy_identity_status()`]) {
      const r = await run(db, 'authenticated', 'aud-1', `SELECT ${call}`)
      expect(r.error?.code, call).toBe('42501')
    }
    // 自己开分类分享仍走得通（upsert_public_category_share 改为定义者后内部照常做封禁检查）
    await ok(db, 'authenticated', 'aud-1', `INSERT INTO categories (user_id, id, name) VALUES ('aud-1', 'c-aud', 'n')`)
    expect(await rpc(db, 'authenticated', 'aud-1', `upsert_public_category_share('c-aud')`)).toMatch(/^cat_/)
  })

  // F-13（error_logs 全局 200 条/分钟）按设计保留：report-error 故意用全局固定限流键（请求头 IP 可伪造），
  // 云函数侧先按全局阈值拦截，库端按来源分桶并无效果。见 docs/DB_AUDIT_20261201.md。
})
