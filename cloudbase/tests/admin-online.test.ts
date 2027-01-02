/**
 * 线上管理后台（admin-console 云函数）：admin_read 契约 + 登录边界 + 写操作 + HTTP 壳。
 */
import { createHash, generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createAdminHandler, createGatewayAuth, deviceName, diagnose, summarizeDevices, matchTotp, readAdminConfig, seal, totpAt, TTL_SEC,
  type AdminConfig, type AdminPorts, type AdminResponse, type Diag,
} from '../_shared/admin-core'
import { SEED_BOOKMARK_IDS } from '../../src/lib/retentionPrompts'
import { newBookmarkId } from '../../src/lib/newId'
import { makeUser, openDb, rpc as userRpc, su } from './harness'
// @ts-expect-error 运维脚本为 .mjs，无类型声明
import { reads } from '../../scripts/admin/queries.mjs'
// @ts-expect-error 同上
import { forward, setCookies } from '../../admin-web/edge-functions/admin-console.js'
// @ts-expect-error 同上
import { buildPage } from '../../scripts/admin/build-web.mjs'
// @ts-expect-error 云函数为 CJS，无类型声明
import { createServer } from '../functions/admin-console/index.js'

type J = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const ORIGIN = 'https://admin.example.test'
const T0 = Date.UTC(2026, 11, 22, 4, 0, 0)
const cfg: AdminConfig = {
  origin: ORIGIN, uid: 'boss', email: 'boss@example.test',
  totpSecret: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', sessionSecret: 's'.repeat(40),
}

let db: PGlite
beforeAll(async () => {
  db = await openDb()
  for (const u of ['boss', 'u1', 'u2', 'u3']) await makeUser(db, u)
  await su(db, `INSERT INTO entitlements (user_id, plan_id, source, expires_at) VALUES
    ('u1','plus_yearly','order', now() + interval '3 days'), ('u2','plus_monthly','order', now() - interval '1 day')`)
  await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ('u3', now() + interval '1 day')`)
  await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, paid_at) VALUES
    ('o1','u1','plus_yearly',10800,'wechat','paid','k1',now()), ('c1','unassigned','plus_monthly',0,'redeem','pending','SECRETCODE',NULL)`)
  await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, raw_callback) VALUES
    ('x1','deleted:abc','plus_monthly',1500,'wechat','pending','kx1','{"unfulfilled":{"reason":"user_gone","channel_order_id":"T9","paid_cents":1500,"at":"2026-12-20T00:00:00Z"}}')`)
  await su(db, `INSERT INTO feedback_messages (message, contact, app_version) VALUES ('你好','','1')`)
  await su(db, `INSERT INTO error_logs (message, component) VALUES ('boom','x'), ('boom','x')`)
  await su(db, `INSERT INTO usage_ledger (user_id, metric, amount, period, kind) VALUES ('u1','ai.tokens.monthly',5,'t','settle')`)
})
afterAll(async () => { await db.close() })

/** 直接用真实 RPC（限流 / 审计 / 取数），只替换时钟、邮箱登录与发信。线上 SDK 会把库函数的 NULL 变成 {}，这里照样模拟 */
const rpc = async (name: string, args: J) => {
  const keys = Object.keys(args)
  const vals = keys.map((k) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]))
  return (await su<J>(db, `SELECT public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) AS v`, vals))[0].v ?? {}
}

let clock = T0
let ports: { [K in keyof AdminPorts]: ReturnType<typeof vi.fn> & AdminPorts[K] }
let jar: Record<string, string>
let session: string
let handle: ReturnType<typeof createAdminHandler>

beforeEach(async () => {
  clock = T0
  jar = {}
  session = ''
  await su(db, `DELETE FROM private.rate_limit_counters`)
  ports = {
    sendCode: vi.fn(async () => 'vid'),
    verifyCode: vi.fn(async (_e: string, _i: string, c: string) => (c === '111111' ? 'boss' : c === '222222' ? 'u1' : null)),
    rpc: vi.fn(rpc),
    notify: vi.fn(async () => {}),
  } as typeof ports
  handle = createAdminHandler(cfg, ports, { now: () => clock, minSendMs: 0 })
})

/** 模拟后台页面：Cookie 由浏览器带，会话凭证由页面内存带 */
async function call(input: J, over: { origin?: string } = {}): Promise<AdminResponse> {
  const body: J = { session, ...input }
  const r = await handle({
    origin: 'origin' in over ? over.origin : ORIGIN,
    cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '),
    body,
  })
  for (const c of r.cookies) {
    const [, k, v] = /^([^=]+)=([^;]*)/.exec(c)!
    if (v) jar[k] = v
    else delete jar[k]
  }
  if (typeof r.body.session === 'string') session = r.body.session
  return r
}
const code = () => totpAt(cfg.totpSecret, Math.floor(clock / 30000))
const wrong = () => (code() === '000000' ? '000001' : '000000')
async function toTotp() {
  await call({ action: 'send', email: cfg.email })
  expect((await call({ action: 'code', code: '111111' })).body.stage).toBe('totp')
}
async function login() {
  await toTotp()
  expect((await call({ action: 'totp', code: code() })).status).toBe(200)
}

describe('admin_read', () => {
  it('与本机管理页口径一致', async () => {
    const local = async (sql: string) => {
      const v = Object.values((await su<J>(db, sql))[0])[0]
      return typeof v === 'string' ? JSON.parse(v) : v
    }
    const cases: [string, J, J][] = [
      ['overview', {}, {}],
      ['users', {}, {}],
      ['users', { filter: 'pro' }, { p_filter: 'pro' }],
      ['users', { filter: 'banned' }, { p_filter: 'banned' }],
      ['users', { q: 'U1@' }, { p_q: 'U1@' }],
      ['users', { q: '%' }, { p_q: '%' }],
      ['users', { offset: 2 }, { p_offset: 2 }],
      ['user', { uid: 'u1' }, { p_q: 'u1' }],
      ['orders', {}, {}],
      ['orders', { filter: 'unfulfilled' }, { p_filter: 'unfulfilled' }],
      ['errors', {}, {}],
    ]
    for (const [view, a, b] of cases) {
      expect(await rpc('admin_read', { p_view: view, ...b }), `${view} ${JSON.stringify(a)}`).toEqual(await local(reads[view](a)))
    }
  })
  it('内部与已注销账号不算现有用户，默认列表不显示；搜索、专门筛选和封禁名单看得到，收入照算', async () => {
    const uids = async (args: J) => ((await rpc('admin_read', { p_view: 'users', ...args })) as J[]).map((r) => r.uid)
    const before = await rpc('admin_read', { p_view: 'overview' })
    const cohort = async () => ((await rpc('admin_funnel', {})) as { cohorts: { registered: number }[] }).cohorts.reduce((n, c) => n + c.registered, 0)
    const registered = await cohort()
    await su(db, `INSERT INTO private.internal_accounts (uid) VALUES ('u1'), ('u3')`)
    await su(db, `INSERT INTO private.closed_accounts (uid_hash) VALUES (private.uid_hash('u2'))`)
    const after = await rpc('admin_read', { p_view: 'overview' })
    expect(after).toMatchObject({ users: before.users - 3, new7: before.new7 - 3, pro: before.pro - 1, expiring: before.expiring - 1, ai_tokens_month: 0, internal: 2, closed: 1,
      income_total: before.income_total, banned: before.banned, errors1: before.errors1 })
    // 注销的人确实注册过，注册周统计仍算；内部账号不算
    expect(await cohort()).toBe(registered - 2)
    expect(await uids({})).toEqual(['boss'])
    expect(await uids({ p_filter: 'pro' })).toEqual([])
    expect((await uids({ p_filter: 'internal' })).sort()).toEqual(['u1', 'u3'])
    expect(await uids({ p_filter: 'closed' })).toEqual(['u2'])
    expect(await uids({ p_filter: 'banned' })).toEqual(['u3'])
    expect(await uids({ p_q: 'u1@' })).toEqual(['u1'])
    expect(await uids({ p_q: 'u2@' })).toEqual(['u2'])
    expect(await rpc('admin_read', { p_view: 'user', p_q: 'u1' })).toMatchObject({ internal: true, closed_at: null })
    expect((await rpc('admin_read', { p_view: 'user', p_q: 'u2' })).closed_at).toBeTruthy()
    // 与本机管理页同口径
    for (const filter of ['all', 'pro', 'banned', 'internal', 'closed']) {
      const v = Object.values((await su<J>(db, reads.users({ filter })))[0])[0]
      expect(typeof v === 'string' ? JSON.parse(v) : v, filter).toEqual(await rpc('admin_read', { p_view: 'users', p_filter: filter }))
    }
    // 注销时标记一并去掉，不留账号标识
    await su(db, `INSERT INTO private.closed_accounts (uid_hash) VALUES (private.uid_hash('u3'))`)
    expect(await su(db, 'SELECT uid FROM private.internal_accounts')).toEqual([{ uid: 'u1' }])
    await su(db, 'DELETE FROM private.internal_accounts')
    await su(db, 'DELETE FROM private.closed_accounts')
  })
  it('不泄露兑换码与 ip_hash，未知视图报错', async () => {
    for (const p_view of ['overview', 'users', 'orders', 'feedback', 'errors']) {
      expect(JSON.stringify(await rpc('admin_read', { p_view }))).not.toMatch(/SECRETCODE|ip_hash|idempotency/)
    }
    await expect(rpc('admin_read', { p_view: 'nope' })).rejects.toThrow('admin_read_unknown_view')
  })
  it('转化统计：只收白名单事件，窗口不早于开始统计的日期，普通用户无权读写', async () => {
    const funnel = async () => (await rpc('admin_funnel', {})) as { since: string | null; d7: J; d30: J }
    expect((await funnel()).since).toBeNull()
    for (const e of ['visit', 'visit', 'first_save', 'auth_open', 'nope', '']) await rpc('record_funnel_event', { p_event: e })
    await su(db, `INSERT INTO private.funnel_daily VALUES ((now() AT TIME ZONE 'Asia/Shanghai')::date - 10, 'visit', 5)`)
    const f = await funnel()
    expect(f.d7).toMatchObject({ visit: 2, first_save: 1, auth_open: 1, login_prompt: 0, purchase_open: 0 })
    expect(f.d30).toMatchObject({ visit: 7, first_save: 1 })
    // AI 采纳与导入：九个动作都收，也都能读出来
    const ai = ['organize_plan', 'organize_apply', 'organize_undo', 'enrich_plan', 'enrich_apply', 'enrich_undo',
      'import_file', 'import_nested', 'import_nested_tags']
    for (const e of ai) expect(await rpc('record_funnel_event', { p_event: e })).toBe(true)
    const adopted = Object.fromEntries(ai.map((e) => [e, 1]))
    expect(await funnel()).toMatchObject({ d7: adopted, d30: adopted })
    // 注册数与来访同一窗口：开始统计之前注册的不算进来
    const regs = async () => Number((await funnel()).d30.registered)
    const before = await regs()
    await su(db, `UPDATE auth.users SET created_at = now() - interval '20 days' WHERE sub = 'u1'`)
    expect(await regs()).toBe(before - 1)
    await su(db, `UPDATE auth.users SET created_at = now() WHERE sub = 'u1'`)
    expect(await regs()).toBe(before)

    await su(db, `UPDATE private.rate_limit_counters SET count = 300 WHERE key = 'funnel:global'`)
    expect(await rpc('record_funnel_event', { p_event: 'visit' })).toBe(false)
    for (const sig of ['public.admin_funnel()', 'public.record_funnel_event(text)']) {
      const [r] = await su<J>(db, `SELECT has_function_privilege('anon', '${sig}', 'EXECUTE') AS a, has_function_privilege('authenticated', '${sig}', 'EXECUTE') AS b`)
      expect(r).toEqual({ a: false, b: false })
    }
    await su(db, 'DELETE FROM private.funnel_daily')
  })
  it('登录用户回访：每天一行、只认本人；满 7 天才算，内部账号不算，90 天后清掉', async () => {
    const active = (a: J = {}) => rpc('admin_active', a) as Promise<J>
    const today = (n = 0) => `(now() AT TIME ZONE 'Asia/Shanghai')::date - ${n}`
    await su(db, 'DELETE FROM private.active_days')
    expect(await active()).toMatchObject({ since: null, d7: 0, d30: 0, due: 0, back: 0 })
    await su(db, `INSERT INTO auth.users (sub, email, created_at) SELECT 'ac' || i, 'ac' || i || '@example.test', now() - make_interval(days => d)
      FROM (VALUES (1, 20), (2, 20), (3, 3), (4, 60), (5, 20)) v(i, d)`)
    await su(db, `INSERT INTO private.internal_accounts (uid) VALUES ('ac5')`)
    // 记录从 30 天前开始：ac4 的第 7 天在那之前，看不全，不算
    await su(db, `INSERT INTO private.active_days VALUES ('ac4', ${today(30)}), ('ac1', ${today(13)}), ('ac2', ${today(14)}), ('ac3', ${today(0)}), ('ac5', ${today(1)})`)
    const base = await active()
    expect(base).toMatchObject({ d7: 1, d30: 3 })
    const others = Number((await su<{ n: string }>(db, `SELECT count(*) AS n FROM auth.users u WHERE sub NOT LIKE 'ac%'
      AND (created_at AT TIME ZONE 'Asia/Shanghai')::date + 7 BETWEEN ${today(30)} AND ${today(1)}
      AND sub NOT IN (SELECT uid FROM private.internal_accounts) AND private.uid_hash(sub) NOT IN (SELECT uid_hash FROM private.closed_accounts)`))[0].n)
    expect([base.due - others, base.back]).toEqual([2, 1])

    for (let i = 0; i < 2; i++) expect(await userRpc(db, 'authenticated', 'ac2', 'record_my_active_day()')).toBe(true)
    const { at, ...seen } = await active({ p_uid: 'ac2' })
    expect(seen).toMatchObject({ d30: 2 })
    expect(Math.abs(Date.now() - new Date(String(at)).getTime())).toBeLessThan(60_000)
    // 只留最后一次的时间：昨天那行的时间在今天再来时抹掉
    await su(db, `INSERT INTO private.active_days (user_id, day, seen_at) VALUES ('ac2', ${today(1)}, now() - interval '1 day')`)
    await userRpc(db, 'authenticated', 'ac2', 'record_my_active_day()')
    expect(await su(db, `SELECT count(*)::int AS n FROM private.active_days WHERE user_id = 'ac2' AND seen_at IS NOT NULL`)).toEqual([{ n: 1 }])
    await su(db, `DELETE FROM private.active_days WHERE user_id = 'ac2' AND day = ${today(1)}`)
    expect((await active()).back).toBe(2)
    expect(await active({ p_uid: 'nobody' })).toMatchObject({ d30: 0, last: null, at: null })

    await su(db, `INSERT INTO private.active_days VALUES ('ac1', ${today(90)}), ('ac1', ${today(89)})`)
    await rpc('cleanup_expired_data', { p_error_log_days: 365, p_trash_days: 0 })
    expect(await su(db, `SELECT ${today()} - day AS ago FROM private.active_days WHERE user_id = 'ac1' ORDER BY 1`)).toEqual([{ ago: 13 }, { ago: 89 }])
    await su(db, 'DELETE FROM private.active_days')
    await su(db, `DELETE FROM private.internal_accounts WHERE uid = 'ac5'`)
    await su(db, `DELETE FROM auth.users WHERE sub LIKE 'ac%'`)
  })
  it('按注册周统计存下自己书签的人：示例不算，超过 24 小时另计，彻底删掉的也认', async () => {
    const seedRe = (await su<{ d: string }>(db, `SELECT pg_get_functiondef('public.admin_funnel()'::regprocedure) AS d`))[0].d.match(/id !~ '([^']+)'/)![1]
    for (const id of SEED_BOOKMARK_IDS) expect(id).toMatch(new RegExp(seedRe))
    expect(newBookmarkId()).not.toMatch(new RegExp(seedRe))

    type C = { week: string; registered: number; own_day1: number; own_ever: number }
    const sum = async () => ((await rpc('admin_funnel', {})) as { cohorts: C[] }).cohorts
      .reduce((a, c) => [a[0] + c.registered, a[1] + c.own_day1, a[2] + c.own_ever], [0, 0, 0])
    const base = await sum()
    await su(db, `INSERT INTO auth.users (sub, email, created_at) SELECT 'co' || i, 'co' || i || '@example.test', now() - interval '3 days' FROM generate_series(1, 4) i`)
    const add = (uid: string, id: string, ago: string) => su(db, `INSERT INTO bookmarks (id, user_id, title, url, notes, attributes, created_at, updated_at)
      VALUES ('${id}', '${uid}', 'x', 'https://example.test', '', '{}', now() - interval '${ago}', now())`)
    await add('co1', 'b1', '3 days')
    await add('co1', 'bm_ulink_home', '3 days')
    await add('co2', 'b1', '3 days')
    await add('co2', 'own-day1', '60 hours')
    await add('co3', 'own-late', '1 hour')
    await su(db, `INSERT INTO deleted_item_graveyard (user_id, table_name, item_id, deleted_at) VALUES ('co4', 'bookmarks', 'own-gone', now() - interval '70 hours')`)
    expect((await sum()).map((n, i) => n - base[i])).toEqual([4, 2, 3])
    await su(db, `DELETE FROM bookmarks WHERE user_id LIKE 'co%'`)
    await su(db, `DELETE FROM deleted_item_graveyard WHERE user_id LIKE 'co%'`)
    await su(db, `DELETE FROM auth.users WHERE sub LIKE 'co%'`)
    expect(await sum()).toEqual(base)
  })
  it('只读，且普通用户无权执行', async () => {
    const sig = 'public.admin_read(text,text,text,integer)'
    const [r] = await su<J>(db, `SELECT provolatile, has_function_privilege('anon', '${sig}', 'EXECUTE') AS a,
      has_function_privilege('authenticated', '${sig}', 'EXECUTE') AS b, has_function_privilege('service_role', '${sig}', 'EXECUTE') AS c
      FROM pg_proc WHERE oid = '${sig}'::regprocedure`)
    expect(r).toEqual({ provolatile: 's', a: false, b: false, c: true })
  })
})

describe('用户诊断', () => {
  beforeAll(async () => {
    await makeUser(db, 'd1')
    await makeUser(db, 'd2')
    await su(db, `UPDATE auth.users SET created_at = now() - interval '9 days' WHERE sub = 'd1'`)
    // 一次存入 60 条（跨 5 分钟），两小时后删掉 55 条；另有 2 条彻底删除
    await su(db, `INSERT INTO bookmarks (id, user_id, title, url, notes, attributes, created_at, updated_at, deleted_at)
      SELECT 'x' || i, 'd1', '私密标题', 'https://secret.example/' || i, CASE WHEN i = 1 THEN '私密备注' ELSE '' END, CASE WHEN i < 3 THEN '{"t":true}' ELSE '{}' END::jsonb,
             now() - interval '9 days' + make_interval(secs => i * 5), now() - interval '9 days' + make_interval(secs => i * 5),
             CASE WHEN i > 5 THEN now() - interval '9 days' + interval '2 hours' END FROM generate_series(1, 60) i`)
    await su(db, `INSERT INTO deleted_item_graveyard (user_id, table_name, item_id, deleted_at) VALUES
      ('d1','bookmarks','p1', now() - interval '8 days 20 hours'), ('d1','bookmarks','p2', now() - interval '8 days 20 hours'), ('d2','bookmarks','p1', now())`)
    await su(db, `INSERT INTO private.ai_turn_charges (uid, turn_id, tier, used, live) VALUES ('d1','t1','trial',2,2), ('d1','t1','trial',1,1), ('d1','t2','trial',12,12), ('d1','t2','trial',1,1)`)
    await su(db, `INSERT INTO feedback_messages (message, contact, app_version) SELECT '我的反馈', ' ' || upper(email) || ' ', '1' FROM auth.users WHERE sub = 'd1'`)
  })

  // 清掉本组造的数据：后面的用例要数用户总数
  afterAll(async () => {
    for (const q of [`DELETE FROM bookmarks WHERE user_id IN ('d1','d2')`, `DELETE FROM data_history WHERE user_id = 'd2'`, `DELETE FROM private.feedback_threads WHERE user_id = 'd2'`, `DELETE FROM usage_ledger WHERE user_id = 'd2'`, `DELETE FROM deleted_item_graveyard WHERE user_id IN ('d1','d2')`,
      `DELETE FROM private.ai_turn_charges WHERE uid = 'd1'`, `DELETE FROM feedback_messages WHERE message = '我的反馈'`, `DELETE FROM auth.users WHERE sub IN ('d1','d2')`]) await su(db, q)
  })

  it('按时间间隔合并，数字正确，不含别人的数据与书签内容', async () => {
    const d = await rpc('admin_diag', { p_uid: 'd1' })
    expect(d).toMatchObject({ live: 5, trashed: 55, purged: 2, noted: 1, tagged: 2, pro: false, errors7: 0 })
    const find = (kind: string, item: string) => d.events.filter((e: J) => e.kind === kind && e.item === item)
    expect(find('add', 'bookmarks').map((e: J) => e.n)).toEqual([60])
    expect(find('trash', 'bookmarks').map((e: J) => e.n)).toEqual([55])
    expect(find('purge', 'bookmarks').map((e: J) => e.n)).toEqual([2])
    expect(d.events.filter((e: J) => e.kind === 'feedback')).toHaveLength(1)
    expect(JSON.stringify(d)).not.toMatch(/私密|secret/)
    const times = d.events.map((e: J) => Date.parse(e.until))
    expect(times).toEqual([...times].sort((a, b) => b - a))
  })

  it('对比快照写明改了什么：按条去重、标出可能是 AI、认出恢复与重复同步，不带内容', async () => {
    const C = (n: number) => `${'A'.repeat(20)}${n}.${'B'.repeat(16)}.${'C'.repeat(24)}`
    await su(db, `INSERT INTO bookmarks (id, user_id, title, url, created_at) SELECT 's' || i, 'd2', '私密标题', 'https://secret.example', now() - interval '5 days' FROM generate_series(1, 6) i`)
    await su(db, `UPDATE bookmarks SET deleted_at = now() - interval '1 hour' WHERE user_id = 'd2' AND id = 's6'`)
    const base = { title: '私密标题', categoryId: 'c1', notes: '', attributes: {}, order: 1, updatedAt: 1 }
    const snap = (id: string, hoursAgo: number, data: object) => su(db, `INSERT INTO data_history (user_id, item_id, item_type, data, created_at)
      VALUES ('d2', '${id}', 'bookmark', '${JSON.stringify({ ...base, ...data })}'::jsonb, now() - interval '${hoursAgo} hours')`)
    for (const id of ['s1', 's2', 's3', 's4', 's5', 's6']) await snap(id, 100, id === 's5' ? { notes: C(1) } : {})
    await snap('s1', 50, { categoryId: 'c2', notes: '私密备注', attributes: { t: true }, updatedAt: 2 })
    await snap('s2', 50, { categoryId: 'c2', updatedAt: 2 })
    await snap('s3', 40, { useCount: 9, updatedAt: 3 })
    await snap('s4', 30, { deletedAt: 1234 })
    await snap('s4', 20, {})
    await snap('s5', 10, { notes: C(2) })
    await snap('s6', 1, { deletedAt: 1234 })
    await su(db, `INSERT INTO usage_ledger (user_id, metric, amount, period, created_at) VALUES ('d2', 'ai.chars', 5, 'x', now() - interval '50 hours 3 minutes')`)
    // 登录时提交的反馈按账号对上，联系方式填什么都行
    await su(db, `WITH f AS (INSERT INTO feedback_messages (message, contact, app_version) VALUES ('我的反馈', 'qq 123', '1') RETURNING id)
      INSERT INTO private.feedback_threads (feedback_id, user_id) SELECT id, 'd2' FROM f`)
    const d = await rpc('admin_diag', { p_uid: 'd2' })
    expect(d.events.filter((e: J) => e.kind === 'feedback')).toHaveLength(1)
    const find = (kind: string) => d.events.filter((e: J) => e.kind === kind && e.item === 'bookmarks')
    expect(find('change')).toHaveLength(1)
    expect(find('change')[0]).toMatchObject({ n: 2, ai: true, fields: { category: 2, notes: 1, tags: 1 } })
    expect(find('resync').map((e: J) => e.n)).toEqual([1])
    expect(find('restore').map((e: J) => e.n)).toEqual([1])
    // s4 删过又恢复；s6 还在回收站，只按 deleted_at 计一次
    expect(find('trash').map((e: J) => e.n)).toEqual([1, 1])
    expect(JSON.stringify(d)).not.toMatch(/私密|secret|AAAA/)
    expect((await rpc('admin_diag', { p_uid: 'd1' })).events.some((e: J) => e.kind === 'change')).toBe(false)
    // 内容没变的重复同步不算活跃
    await snap('s3', 0, { useCount: 10, updatedAt: 4 })
    const later = await rpc('admin_diag', { p_uid: 'd2' })
    expect(later.last_active).toBe(d.last_active)
  })

  it('同一提问没用满就再扣才算重复；用满 12 个请求后续扣是正常的', async () => {
    expect(await rpc('admin_diag', { p_uid: 'd1' })).toMatchObject({ dup_charges: 1, fast_charges: 4 })
    expect((await rpc('admin_diag', { p_uid: 'd2' })).fast_charges).toBe(0)
  })

  it('登录后经接口取到异常提醒；查无此人 404；没登录读不到', async () => {
    expect((await call({ action: 'diag', q: 'd1' })).status).toBe(401)
    clock = Date.now()
    await login()
    const r = await call({ action: 'diag', q: 'd1' })
    expect(r.status).toBe(200)
    const alerts = (r.body.data as J).alerts.map((a: J) => a.text)
    expect(alerts).toContain('曾一次存入 60 条书签，现在只剩 5 条')
    expect(alerts).toContain('同一次 AI 提问被重复扣了 1 次')
    expect((await call({ action: 'diag', q: 'nobody' })).status).toBe(404)
  })

  it('登录过的设备：没有会话表时为空；只给大致名称，不带原始信息、IP 与别人的记录', async () => {
    expect(await rpc('admin_devices', { p_uid: 'd1' })).toEqual([])
    const edge = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/'
    await su(db, 'CREATE TABLE auth.token (user_id text, user_agent text, ip text, created_at timestamptz)')
    try {
      await su(db, `INSERT INTO auth.token VALUES ('d1','${edge}158.0','9.9.9.9', now() - interval '5 days'), ('d1','${edge}159.0','9.9.9.9', now() - interval '1 day'),
        ('d1','node','9.9.9.9', now()), ('d2','Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) Safari/604.1','9.9.9.9', now())`)
      clock = Date.now()
      await login()
      const data = (await call({ action: 'diag', q: 'd1' })).body.data as J
      expect(data.devices).toHaveLength(1)
      expect(data.devices[0].name).toBe('Windows 电脑 · Edge')
      expect(Date.now() - Date.parse(data.devices[0].at)).toBeLessThan(2 * 86_400_000)
      expect(JSON.stringify(data)).not.toMatch(/Mozilla|9\.9\.9\.9|159/)
    } finally { await su(db, 'DROP TABLE auth.token') }
    // 取设备失败不影响诊断
    ports.rpc.mockImplementation((n: string, a: J) => (n === 'admin_devices' ? Promise.reject(new Error('x')) : rpc(n, a)))
    expect((await call({ action: 'diag', q: 'd1' })).body.data).toMatchObject({ live: 5, devices: null })
    ports.rpc.mockImplementation(rpc)
  })

  it.each([
    ['Mozilla/5.0 (Linux; U; Android 16; zh-CN; 23117RK66C Build/B) AppleWebKit/537.36 Version/4.0 Chrome/144.0 Quark/10.23.5 Mobile Safari/537.36', '安卓手机 · 夸克'],
    ['Mozilla/5.0 (Linux; Android 16; V2352A Build/B) AppleWebKit/537.36 Chrome/146.0 Mobile Safari/537.36 VivoBrowser/32.0', '安卓手机 · vivo 浏览器'],
    ['Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 Chrome/158.0 Mobile Safari/537.36 EdgA/158.0', '安卓手机 · Edge'],
    ['Mozilla/5.0 (Android 17; Mobile; rv:160.0) Gecko/160.0 Firefox/160.0', '安卓手机 · Firefox'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 27_2 like Mac OS X) AppleWebKit/605.1.15 EdgiOS/158.0 Version/27.0 Mobile/15E148 Safari/604.1', 'iPhone · Edge'],
    ['Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Version/26.3 Mobile/15E148 Safari/604.1', 'iPhone · Safari'],
    ['Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/159.0 Safari/537.36', 'Mac 电脑 · Chrome'],
    ['Mozilla/5.0 (Windows NT 10.0; Win64; x64)', 'Windows 电脑'],
    ['奇怪的东西', '其他设备'],
  ])('设备名 %#', (ua, name) => { expect(deviceName(ua)).toBe(name) })
  it('设备数据形状不对时不报错', () => {
    expect(summarizeDevices(null)).toBeNull()
    expect(summarizeDevices([{ ua: 1 }, null])).toEqual([])
  })

  it('只读，普通用户无权执行', async () => {
    for (const sig of ['public.admin_diag(text)', 'public.admin_devices(text)', 'public.admin_active(text)']) {
      for (const [role, ok] of [['anon', false], ['authenticated', false], ['service_role', true]] as const) {
        expect((await su<J>(db, `SELECT has_function_privilege($1, $2, 'EXECUTE') AS ok`, [role, sig]))[0].ok, role).toBe(ok)
      }
      expect((await su<J>(db, `SELECT provolatile AS v FROM pg_proc WHERE oid = $1::regprocedure`, [sig]))[0].v).toBe('s')
    }
  })

  describe('diagnose', () => {
    const now = T0
    const at = (days: number) => new Date(now - days * 86_400_000).toISOString()
    const base: Diag = { created_at: at(10), last_active: at(0), live: 12, trashed: 0, purged: 0, trial_used: 0, trial_limit: 10, pro: false, errors7: 0, dup_charges: 0, fast_charges: 0, events: [] }
    const ev = (kind: string, n: number) => ({ kind, item: 'bookmarks', note: '', at: at(1), until: at(1), n })
    const texts = (d: Partial<Diag>) => diagnose({ ...base, ...d }, now).map((a) => a.text)
    it.each<[string, Partial<Diag>, string[]]>([
      ['正常用户', {}, []],
      ['正常大量导入', { live: 600, events: [ev('add', 600)] }, []],
      ['偶尔删几条', { live: 40, trashed: 10, events: [ev('trash', 10)] }, []],
      ['大量删除但还剩不少', { live: 100, trashed: 90, events: [ev('trash', 90)] }, ['曾在短时间内删除 90 条书签，现在还有 100 条']],
      ['初始书签被彻底删除', { live: 0, purged: 12, events: [ev('purge', 12)] }, ['现在没有书签：12 条都已删除，其中 12 条是彻底删除']],
      ['从没有过书签', { live: 0 }, ['云端从来没有过书签，可能一直没同步成功']],
      ['试用用完', { trial_used: 10 }, ['10 次免费 AI 已用完']],
      ['一分钟连扣三次', { fast_charges: 3 }, ['1 分钟内扣了 3 次 AI，可能是重复扣次']],
      ['会员不提示试用', { trial_used: 10, pro: true }, []],
      ['注册后没再来', { last_active: at(9.9) }, ['注册当天之后，云端没有新的记录']],
      ['刚注册不算流失', { created_at: at(1), last_active: at(1) }, []],
    ])('%s', (_n, d, want) => { expect(texts(d)).toEqual(want) })
  })
})

describe('登录边界', () => {
  it('完整登录后可读数据，写审计并发提醒', async () => {
    expect((await call({ action: 'status' })).body.stage).toBe('email')
    await login()
    expect((await call({ action: 'overview' })).body.data).toMatchObject({ users: 4, funnel: { since: null } })
    // 转化统计取不到时概览照常可用
    ports.rpc.mockImplementation((n: string, a: J) => (n === 'admin_funnel' ? Promise.reject(new Error('x')) : rpc(n, a)))
    expect((await call({ action: 'overview' })).body.data).toMatchObject({ users: 4, funnel: null })
    ports.rpc.mockImplementation(rpc)
    expect((await call({ action: 'user', q: 'nobody' })).status).toBe(404)
    expect(ports.notify).toHaveBeenCalledOnce()
    const rows = await su<J>(db, `SELECT DISTINCT action FROM audit_log WHERE uid = 'boss' ORDER BY action`)
    expect(rows.map((x) => x.action)).toEqual(['admin_device', 'admin_login'])
  })
  it('来源不是后台域名一律拒绝', async () => {
    await login()
    for (const origin of [undefined, 'null', 'https://example.test', `${ORIGIN}.evil.test`]) {
      expect((await call({ action: 'overview' }, { origin })).status).toBe(403)
    }
  })
  it('主站脚本只能带 Cookie，拿不到凭证就读不到数据', async () => {
    await login()
    expect(Object.keys(jar)).toEqual(['__Secure-ulink_admin_d'])
    for (const stolen of [undefined, '', 1, {}, 'x', Object.values(jar)[0]]) {
      expect((await call({ action: 'users', session: stolen })).status).toBe(401)
    }
    expect((await call({ action: 'status', session: '' })).body).toEqual({ stage: 'totp' })
    // 反过来，只有凭证没有设备 Cookie 也不行
    jar = {}
    expect((await call({ action: 'users' })).status).toBe(401)
  })
  it('动态码每天最多试 40 次，换 15 分钟窗口也绕不过', async () => {
    await toTotp()
    await su(db, `INSERT INTO private.rate_limit_counters (key, count, window_secs) VALUES ('admin:totp-day', 40, 86400)`)
    expect((await call({ action: 'totp', code: code() })).status).toBe(429)
  })
  it('未登录、只过第一步都读不到数据', async () => {
    expect((await call({ action: 'users' })).status).toBe(401)
    expect((await call({ action: 'totp', code: code() })).status).toBe(401)
    await toTotp()
    expect((await call({ action: 'users' })).status).toBe(401)
    expect(ports.rpc.mock.calls.some(([n]) => n === 'admin_read')).toBe(false)
  })
  it('别的邮箱不会收到验证码，回答与正确邮箱相同', async () => {
    const a = await call({ action: 'send', email: 'u1@example.test' })
    expect(ports.sendCode).not.toHaveBeenCalled()
    const b = await call({ action: 'send', email: ' BOSS@example.test ' })
    expect(a.body).toEqual(b.body)
    expect(a.cookies[0].length).toBe(b.cookies[0].length)
  })
  it('其他账号即使通过邮箱验证也进不来', async () => {
    await call({ action: 'send', email: cfg.email })
    expect((await call({ action: 'code', code: '222222' })).status).toBe(403)
    expect((await call({ action: 'status' })).body.stage).toBe('email')
  })
  it('动态码连错 5 次锁定，之后正确的也不行', async () => {
    await toTotp()
    for (let i = 0; i < 5; i++) expect((await call({ action: 'totp', code: wrong() })).status).toBe(400)
    expect((await call({ action: 'totp', code: code() })).status).toBe(429)
  })
  it('同一个动态码不能用第二次', async () => {
    await login()
    expect((await call({ action: 'totp', code: code() })).body.error).toContain('已经用过')
  })
  it('会话 2 小时、设备 30 天后失效', async () => {
    await login()
    clock += TTL_SEC.session * 1000
    expect((await call({ action: 'overview' })).body.stage).toBe('totp')
    clock = T0 + TTL_SEC.device * 1000
    expect((await call({ action: 'overview' })).body.stage).toBe('email')
  })
  it('凭证不能篡改、不能换用途，换密钥后全部失效', async () => {
    await login()
    const good = session
    session = seal(cfg, 'device', '1', clock)
    expect((await call({ action: 'overview' })).status).toBe(401)
    session = (good[0] === 'A' ? 'B' : 'A') + good.slice(1)
    expect((await call({ action: 'overview' })).status).toBe(401)
    session = good
    expect((await call({ action: 'overview' })).status).toBe(200)
    handle = createAdminHandler({ ...cfg, sessionSecret: 'n'.repeat(40) }, ports, { now: () => clock })
    expect((await call({ action: 'overview' })).body.stage).toBe('email')
  })
  it('凭证 Cookie 脚本不可读、只走 HTTPS、不跨站', async () => {
    await call({ action: 'send', email: cfg.email })
    const r = await call({ action: 'code', code: '111111' })
    expect(r.cookies[0]).toMatch(/^__Secure-.*; Path=\/admin-console; Max-Age=2592000; Secure; HttpOnly; SameSite=Strict$/)
    expect((await call({ action: 'totp', code: code() })).cookies).toEqual([])
  })
  it('限流或审计出错时拒绝登录；提醒邮件失败不挡登录', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await toTotp()
    for (const bad of ['consume_rate_limit', 'fn_audit_write']) {
      ports.rpc.mockImplementation(async (n: string, a: J) => { if (n === bad) throw new Error('down'); return rpc(n, a) })
      const r = await call({ action: 'totp', code: code() })
      expect(r.status).toBe(503)
      expect(r.cookies).toEqual([])
      clock += 30000
    }
    ports.rpc.mockImplementation(rpc)
    ports.notify.mockRejectedValue(new Error('smtp'))
    expect((await call({ action: 'totp', code: code() })).status).toBe(200)
    log.mockRestore()
  })
  it('写操作不能当接口名直接调，参数越界被拒', async () => {
    await login()
    for (const action of ['grant', 'ban', 'refund', 'ops', 'constructor', '__proto__']) expect((await call({ action })).status).toBe(404)
    for (const bad of [{ offset: -1 }, { offset: '0' }, { q: 'x'.repeat(121) }, { q: {} }, { filter: 'x' }]) {
      expect((await call({ action: 'users', ...bad })).status).toBe(400)
    }
  })
})

describe('写操作', () => {
  let n = 0
  const opId = () => `op-000000000000000-${++n}`
  /** 换到下一个动态码再提交，模拟真人等下一个码 */
  const write = (op: string, args: J, over: J = {}) => {
    clock += 30000
    return call({ action: 'write', op, opId: opId(), code: code(), args: { note: '测试', ...args }, ...over })
  }
  const audits = async (action: string) => su<J>(db, `SELECT uid, object_id, detail FROM audit_log WHERE action = $1 ORDER BY id`, [action])
  const daysLeft = async (uid: string) =>
    Number((await su<J>(db, `SELECT extract(epoch FROM expires_at - now()) / 86400 AS d FROM entitlements WHERE user_id = $1`, [uid]))[0].d)
  beforeEach(async () => {
    await su(db, `DELETE FROM audit_log WHERE action LIKE 'admin\\_%'`)
    await login()
    ports.notify.mockClear()
  })

  it('没有会话、只有 Cookie、来源不对都不能执行', async () => {
    clock += 30000
    const req = { action: 'write', op: 'grant', opId: opId(), code: code(), args: { uid: 'u1', days: 7, note: 'x' } }
    expect((await call({ ...req, session: '' })).status).toBe(401)
    expect((await call(req, { origin: 'https://evil.test' })).status).toBe(403)
    expect(ports.rpc.mock.calls.some(([x]) => x === 'admin_write')).toBe(false)
  })
  it('每次都要没用过的动态码：不带、错误、登录用过的都不行', async () => {
    const base = { action: 'write', op: 'grant', args: { uid: 'u1', days: 7, note: 'x' } }
    expect((await call({ ...base, opId: opId(), code: code() })).body.error).toContain('已经用过')
    clock += 30000
    for (const c of [undefined, '', '12345', wrong()]) expect((await call({ ...base, opId: opId(), code: c })).status).toBe(400)
    expect(await audits('admin_grant')).toEqual([])
    expect((await call({ ...base, opId: opId(), code: code() })).status).toBe(200)
    expect((await call({ ...base, opId: opId(), code: code() })).status).toBe(400)
    expect(await audits('admin_grant')).toHaveLength(1)
  })
  it('动态码连错 10 次锁定写操作', async () => {
    for (let i = 0; i < 10; i++) expect((await write('unban', { uid: 'u3' }, { code: '00000x' })).status).toBe(400)
    clock += 30000
    for (let i = 0; i < 10; i++) expect((await call({ action: 'write', op: 'unban', opId: opId(), code: wrong(), args: { uid: 'u3', note: 'x' } })).status).toBe(400)
    expect((await write('unban', { uid: 'u3' })).status).toBe(429)
  })
  it('查不到用户时返回 404，不当成空用户', async () => {
    expect((await call({ action: 'user', q: 'no-such-user' })).status).toBe(404)
  })
  it('没收到结果时用同一编号重试：不用新动态码，也不重复执行', async () => {
    const id = opId()
    const before = await daysLeft('u1')
    const a = await write('grant', { uid: 'u1', days: 10 }, { opId: id })
    const b = await call({ action: 'write', op: 'grant', opId: id, code: 'x', args: { uid: 'u1', days: 10, note: '测试' } })
    expect(b).toEqual(a)
    expect(await daysLeft('u1')).toBeCloseTo(before + 10, 1)
    expect(await audits('admin_grant')).toHaveLength(1)
    const again = await rpc('admin_write', { p_actor: 'boss', p_op_id: id, p_op: 'grant', p_args: { uid: 'u1', days: 10, note: 'x' } })
    expect(again).toEqual(a.body.data)
    expect(await daysLeft('u1')).toBeCloseTo(before + 10, 1)
  })
  it('延长会员：到期后从现在算，写审计并发邮件', async () => {
    const r = await write('grant', { uid: 'u2', days: 30, note: ' 补偿 ' })
    expect(r.body.data).toMatchObject({ ok: true, action: 'admin_grant', email: 'u2@example.test', detail: { days: 30, note: '补偿', via: 'online' } })
    expect(await daysLeft('u2')).toBeCloseTo(30, 1)
    expect((await audits('admin_grant'))[0].uid).toBe('u2')
    expect(ports.notify).toHaveBeenCalledOnce()
    expect(ports.notify.mock.calls[0].join()).toMatch(/延长会员[^]*u2@example\.test[^]*30 天[^]*补偿/)
    await su(db, `UPDATE entitlements SET expires_at = NULL WHERE user_id = 'u2'`)
    expect((await write('grant', { uid: 'u2', days: 1 })).body.error).toContain('永久会员')
    expect((await write('grant', { uid: 'nobody', days: 1 })).status).toBe(409)
  })
  it('封禁与解封；不能封自己', async () => {
    const banned = async (uid: string) => (await su<J>(db, `SELECT banned_until > now() AS b FROM user_security WHERE user_id = $1`, [uid]))[0]?.b ?? false
    expect((await write('ban', { uid: 'u1', days: 7 })).status).toBe(200)
    expect(await banned('u1')).toBe(true)
    expect((await write('ban', { uid: 'u1', days: null })).body.data).toMatchObject({ detail: { permanent: true } })
    expect((await write('unban', { uid: 'u1' })).status).toBe(200)
    expect(await banned('u1')).toBeFalsy()
    expect((await write('unban', { uid: 'u1' })).status).toBe(409)
    expect((await write('ban', { uid: 'boss', days: 1 })).body.error).toContain('自己')
    expect(await banned('boss')).toBe(false)
  })
  it('标记与取消内部账号：不能重复，写审计并发邮件；普通用户读不到名单', async () => {
    expect((await write('mark_internal', { uid: 'u1' })).body.data).toMatchObject({ ok: true, action: 'admin_mark_internal', email: 'u1@example.test' })
    expect(ports.notify.mock.calls[0].join()).toContain('标为内部账号')
    expect((await call({ action: 'users', filter: 'internal' })).body.data).toMatchObject([{ uid: 'u1', internal: true }])
    expect((await write('mark_internal', { uid: 'u1' })).body.error).toContain('已经是')
    expect((await write('unmark_internal', { uid: 'u1' })).status).toBe(200)
    expect((await write('unmark_internal', { uid: 'u1' })).status).toBe(409)
    expect((await write('mark_internal', { uid: 'nobody' })).status).toBe(409)
    expect(await audits('admin_mark_internal')).toHaveLength(1)
    expect((await su<J>(db, `SELECT has_table_privilege('authenticated', 'private.internal_accounts', 'SELECT') AS a`))[0].a).toBe(false)
  })
  it('站内回信：只有本人看得到，改过重新变未读，没关联账号的不能回', async () => {
    const add = async (msg: string, uid?: string) => {
      const [{ id }] = await su<J>(db, 'INSERT INTO feedback_messages (message) VALUES ($1) RETURNING id', [msg])
      if (uid) expect(await rpc('link_feedback', { p_id: id, p_uid: uid })).toBe(true)
      return id as string
    }
    const inbox = (uid: string) => userRpc<J[]>(db, 'authenticated', uid, 'my_feedback_replies()')
    const mark = (uid: string, r: J) => userRpc(db, 'authenticated', uid, `mark_my_replies_read($1::uuid[], $2)`, [[r.id], r.replied_at])
    const mine = await add('按钮点不动', 'u1')
    const guest = await add('没登录提的')
    // 截图：没关联账号的不收，超过 300KB 的存不进，每个账号每天 15 张封顶
    const png = Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n', 'latin1'), Buffer.alloc(200, 7)]).toString('base64')
    const attach = (p_id: string, p_n: number, p_data = png) => rpc('add_feedback_image', { p_id, p_n, p_mime: 'image/png', p_data })
    expect(await attach(guest, 1)).toBe(false)
    expect(await attach(mine, 1)).toBe(true)
    expect(await attach(mine, 3)).toBe(true)
    await expect(attach(mine, 2, Buffer.alloc(307201).toString('base64'))).rejects.toThrow()
    const look = (q: string, offset: number) => call({ action: 'feedback_image', q, offset })
    expect((await look(mine, 3)).body.data).toEqual({ mime: 'image/png', data: png })
    expect((await look(mine, 2)).status).toBe(404)
    for (const [q, n] of [['x', 1], [mine, 0], [mine, 4]] as const) expect((await look(q, n)).status).toBe(400)
    await su(db, `INSERT INTO private.feedback_images SELECT gen_random_uuid(), 1, 'u1', 'image/png', 'x' FROM generate_series(1, 13)`)
    expect(await attach(mine, 2)).toBe(false)
    expect(await inbox('u1')).toEqual([])

    const r = await write('reply', { feedbackId: mine, reply: '  已修好 <b>\n刷新即可  ' })
    expect(r.body.data).toMatchObject({ ok: true, action: 'admin_reply', email: 'u1@example.test' })
    expect(JSON.stringify(await audits('admin_reply'))).not.toContain('已修好')
    expect(ports.notify.mock.calls[0].join()).toContain('已修好')
    const [first] = await inbox('u1')
    expect(first).toMatchObject({ id: mine, message: '按钮点不动', reply: '已修好 <b>\n刷新即可', unread: true })
    expect(await inbox('u2')).toEqual([])
    await mark('u2', first)
    expect((await inbox('u1'))[0].unread).toBe(true)
    await mark('u1', first)
    expect((await inbox('u1'))[0].unread).toBe(false)

    expect((await write('reply', { feedbackId: mine, reply: '更正' })).status).toBe(200)
    // 拿旧列表标已读，不会把改过的那封也标掉
    await mark('u1', first)
    expect((await inbox('u1'))[0]).toMatchObject({ reply: '更正', unread: true })

    expect((await write('reply', { feedbackId: guest, reply: '你好' })).body.error).toContain('没有关联账号')
    for (const args of [{ feedbackId: mine, reply: ' ' }, { feedbackId: mine, reply: 'x'.repeat(1001) }, { feedbackId: 'x', reply: '好' }]) {
      expect((await write('reply', args)).status).toBe(400)
    }
    const list = (await call({ action: 'feedback' })).body.data as J[]
    expect(list.find((f) => f.id === mine)).toMatchObject({ uid: 'u1', email: 'u1@example.test', reply: '更正', read_at: null, images: [1, 3] })
    expect(list.find((f) => f.id === guest)).toMatchObject({ uid: null, reply: null })
    await su(db, 'DELETE FROM private.feedback_images')
    await su(db, 'DELETE FROM private.feedback_threads')
    await su(db, 'DELETE FROM feedback_messages WHERE id = ANY ($1)', [[mine, guest]])
  })
  it('已注销的账号不能延长会员或标为内部，解封仍可用', async () => {
    await su(db, `INSERT INTO private.closed_accounts (uid_hash) VALUES (private.uid_hash('u2'))`)
    await su(db, `INSERT INTO user_security (user_id, banned_until) VALUES ('u2', now() + interval '1 day') ON CONFLICT (user_id) DO UPDATE SET banned_until = EXCLUDED.banned_until`)
    const before = await su(db, `SELECT * FROM entitlements WHERE user_id = 'u2'`)
    for (const [op, args] of [['grant', { days: 1 }], ['mark_internal', {}]] as const) {
      const r = await write(op, { uid: 'u2', ...args })
      expect(r.status).toBe(409)
      expect(r.body.error).toContain('已注销')
    }
    expect(await su(db, `SELECT * FROM entitlements WHERE user_id = 'u2'`)).toEqual(before)
    expect(await su(db, `SELECT * FROM private.internal_accounts WHERE uid = 'u2'`)).toEqual([])
    expect((await write('unban', { uid: 'u2' })).status).toBe(200)
    await su(db, 'DELETE FROM private.closed_accounts')
  })
  it('登记退款：累计不超过订单金额，全额终止会员，兑换码不能退', async () => {
    await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, paid_at)
      VALUES ('o9','u1','plus_monthly',1500,'alipay','paid','k9',now())`)
    expect((await write('refund', { orderId: 'o9', cents: 500 })).body.data).toMatchObject({ detail: { full_refund: false, cents: 500 } })
    expect((await write('refund', { orderId: 'o9', cents: 1500 })).body.error).toContain('超过')
    expect((await write('refund', { orderId: 'c1', cents: 1 })).status).toBe(409)
    expect((await write('refund', { orderId: 'o9', cents: 1000 })).body.data).toMatchObject({ detail: { full_refund: true, downgraded: true } })
    expect(await daysLeft('u1')).toBeLessThanOrEqual(0)
  })
  it('兑换码：创建后能兑换，明文不进审计 / 邮件 / 列表', async () => {
    const r = await write('codes', { plan: 'plus_monthly', count: 3, days: 30, note: '送朋友' })
    const { codes } = r.body.data as { codes: string[] }
    expect(new Set(codes).size).toBe(3)
    for (const c of codes) expect(c).toMatch(/^[A-HJ-NP-Z2-9]{8}$/)
    const list = (await call({ action: 'codes' })).body.data as J[]
    const mine = list.filter((x) => x.note === '送朋友')
    expect(mine.map((x) => x.tail).sort()).toEqual(codes.map((c) => c.slice(4)).sort())
    expect(mine.every((x) => x.state === 'unused')).toBe(true)
    const seen = JSON.stringify([await su(db, `SELECT * FROM audit_log`), ports.notify.mock.calls, list])
    for (const c of codes) expect(seen).not.toContain(c)

    // u3 封禁中：不能兑换，码不消耗
    expect(await rpc('redeem_code', { p_code: codes[0], p_uid: 'u3' })).toMatchObject({ ok: false, reason: 'banned' })
    expect(await rpc('redeem_code', { p_code: codes[0], p_uid: 'fresh-redeemer' })).toMatchObject({ ok: true })
    const idOf = (c: string) => mine.find((x) => x.tail === c.slice(4))!.id
    expect((await write('void', { orderId: idOf(codes[0]) })).status).toBe(409)
    expect((await write('void', { orderId: idOf(codes[1]) })).status).toBe(200)
    expect(await rpc('redeem_code', { p_code: codes[1], p_uid: 'u3' })).toMatchObject({ ok: false })
    expect((await write('void', { orderId: 'o1' })).status).toBe(409)
    const after = Object.fromEntries(((await call({ action: 'codes' })).body.data as J[]).map((x) => [x.tail, x.state]))
    expect(codes.map((c) => after[c.slice(4)])).toEqual(['used', 'void', 'unused'])
  })
  it('上限在数据库里执行：兑换码每天 30 个，全部操作每天 30 次', async () => {
    for (let i = 0; i < 3; i++) expect((await write('codes', { plan: 'plus_yearly', count: 10, days: 7 })).status).toBe(200)
    expect((await write('codes', { plan: 'plus_yearly', count: 1, days: 7 })).body.error).toContain('30 个')
    await su(db, `INSERT INTO audit_log (uid, action, detail) SELECT 'u1', 'admin_ban', '{"via":"online"}' FROM generate_series(1, 27)`)
    expect((await write('unban', { uid: 'u1' })).body.error).toContain('30 次')
    // 绕过云函数直接调也一样有上限
    const direct = (p_op: string, args: J) => rpc('admin_write', { p_actor: 'boss', p_op_id: opId(), p_op, p_args: { note: 'x', ...args } })
    await su(db, `DELETE FROM audit_log WHERE action LIKE 'admin\\_%'`)
    for (const [op, args] of [
      ['grant', { uid: 'u1', days: 367 }], ['grant', { uid: 'u1' }], ['ban', { uid: 'u1', days: 0 }],
      ['codes', { plan: 'plus_monthly', days: 7, codes: Array(11).fill('ABCDEFGH') }],
      ['codes', { plan: 'plus_monthly', codes: ['ABCDEFGH'] }], ['codes', { plan: 'plus_monthly', days: 7, codes: ['abc'] }],
      ['grant', { uid: 'u1', days: 1, note: ' ' }],
    ] as [string, J][]) expect(await direct(op, args), op).toMatchObject({ ok: false, reason: 'bad_args' })
    expect(await direct('codes', { plan: 'free', days: 7, codes: ['ABCDEFGH'] })).toMatchObject({ reason: 'plan_inactive' })
    await expect(direct('drop', {})).rejects.toThrow('admin_write_unknown_op')
  })
  it('参数不对时不消耗动态码，未知操作 404', async () => {
    clock += 30000
    const c = code()
    const bad: [string, J][] = [
      ['grant', { uid: 'u1', days: 0 }], ['grant', { uid: 'u1', days: 367 }], ['grant', { uid: 'u1', days: '7' }], ['grant', { uid: "u1'", days: 7 }],
      ['ban', { uid: 'u1' }], ['refund', { orderId: 'o1', cents: 1.5 }], ['codes', { plan: 'plus_monthly', count: 11, days: 7 }],
      ['codes', { plan: 'plus_monthly', count: 1, days: 0 }], ['void', {}], ['grant', { uid: 'u1', days: 7, note: ' ' }], ['grant', { uid: 'u1', days: 7, note: 'x'.repeat(201) }],
    ]
    for (const [op, args] of bad) {
      expect((await call({ action: 'write', op, opId: opId(), code: c, args: { note: 'x', ...args } })).status, op + JSON.stringify(args)).toBe(400)
    }
    for (const op of ['constructor', '__proto__', 'delete', undefined]) expect((await call({ action: 'write', op, opId: opId(), code: c, args: {} })).status).toBe(404)
    expect((await call({ action: 'write', op: 'grant', opId: 'short', code: c, args: { uid: 'u1', days: 1, note: 'x' } })).status).toBe(400)
    expect((await call({ action: 'write', op: 'ban', opId: opId(), code: c, args: { uid: 'u2', days: 1, note: 'x' } })).status).toBe(200)
  })
  it('限流或数据库出错时不执行；邮件失败不影响结果', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    for (const bad of ['consume_rate_limit', 'admin_write', 'admin_op_result']) {
      ports.rpc.mockImplementation(async (x: string, a: J) => { if (x === bad) throw new Error('down'); return rpc(x, a) })
      expect((await write('ban', { uid: 'u2', days: 1 })).status).toBe(503)
    }
    ports.rpc.mockImplementation(rpc)
    expect(await audits('admin_ban')).toEqual([])
    ports.notify.mockRejectedValue(new Error('smtp'))
    expect((await write('ban', { uid: 'u2', days: 1 })).status).toBe(200)
    log.mockRestore()
  })
  it('普通用户无权执行，查询函数只读', async () => {
    for (const [sig, vol] of [['admin_write(text,text,text,jsonb)', 'v'], ['admin_op_result(text)', 's'], ['admin_codes(integer)', 's']]) {
      const [r] = await su<J>(db, `SELECT provolatile, has_function_privilege('anon', 'public.${sig}', 'EXECUTE') AS a,
        has_function_privilege('authenticated', 'public.${sig}', 'EXECUTE') AS b, has_function_privilege('service_role', 'public.${sig}', 'EXECUTE') AS c
        FROM pg_proc WHERE oid = 'public.${sig}'::regprocedure`)
      expect(r, sig).toEqual({ provolatile: vol, a: false, b: false, c: true })
    }
  })
})

describe('通行密钥（指纹 / 面容）', () => {
  /** 软件模拟的验证器；over 用来伪造单个字段 */
  function device(id: string) {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' })
    const key = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
    const answer = (c: J, over: { origin?: string; type?: string; rpId?: string; flags?: number; challenge?: string; signer?: KeyObject; cross?: boolean } = {}) => {
      const clientData = Buffer.from(JSON.stringify({ type: over.type ?? 'webauthn.get', challenge: over.challenge ?? c.challenge, origin: over.origin ?? ORIGIN, crossOrigin: over.cross ?? false }))
      const authData = Buffer.concat([createHash('sha256').update(over.rpId ?? 'admin.example.test').digest(), Buffer.from([over.flags ?? 0x05, 0, 0, 0, 0])])
      const signature = sign('sha256', Buffer.concat([authData, createHash('sha256').update(clientData).digest()]), over.signer ?? privateKey)
      return { token: c.token, id, clientData: clientData.toString('base64url'), authData: authData.toString('base64url'), signature: signature.toString('base64url') }
    }
    return { id, key, answer }
  }
  type Device = ReturnType<typeof device>
  const bind = (d: Device) => { clock += 30000; return call({ action: 'passkey-add', id: d.id, key: d.key, name: '我的手机', code: code() }) }
  const challenge = async (input: J = { action: 'login-challenge' }) => (await call(input)).body as J
  let n = 0
  const grant = (over: J = {}) => ({ op: 'grant', opId: `op-passkey-0000000-${++n}`, args: { uid: 'u1', days: 1, note: 'x' }, ...over })
  let phone: Device
  beforeEach(async () => {
    await su(db, 'DELETE FROM private.admin_passkeys')
    await login()
    phone = device('phone-1')
    expect((await bind(phone)).status).toBe(200)
  })

  it('绑定后在全新浏览器里一步登录，同时写审计、发邮件', async () => {
    jar = {}
    session = ''
    ports.notify.mockClear()
    const r = await call({ action: 'passkey-login', passkey: phone.answer(await challenge()) })
    expect(r.body.stage).toBe('ok')
    expect((await call({ action: 'overview' })).status).toBe(200)
    expect(ports.notify).toHaveBeenCalledOnce()
    const list = (await call({ action: 'passkeys' })).body.data as J[]
    expect(list).toMatchObject([{ id: 'phone-1', name: '我的手机' }])
    expect(list[0].last_used_at).toBeTruthy()
    expect(JSON.stringify(list)).not.toContain(phone.key)
  })
  it('伪造任何一项都登录不了', async () => {
    const other = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey
    for (const over of [
      { origin: 'https://ulink.example.test' }, { type: 'webauthn.create' }, { rpId: 'example.test' }, { flags: 0x01 }, { flags: 0x04 },
      { challenge: 'AAAA' }, { signer: other }, { cross: true },
    ]) expect((await call({ action: 'passkey-login', passkey: phone.answer(await challenge(), over) })).status, JSON.stringify(over)).toBe(400)
    const stranger = device('stranger')
    expect((await call({ action: 'passkey-login', passkey: stranger.answer(await challenge()) })).status).toBe(400)
    for (const bad of [undefined, null, 'x', {}, { ...phone.answer(await challenge()), token: 'x' }]) {
      expect((await call({ action: 'passkey-login', passkey: bad })).status).toBe(400)
    }
  })
  it('质询只能用一次，2 分钟后过期', async () => {
    const a = phone.answer(await challenge())
    expect((await call({ action: 'passkey-login', passkey: a })).status).toBe(200)
    expect((await call({ action: 'passkey-login', passkey: a })).status).toBe(400)
    const b = phone.answer(await challenge())
    clock += TTL_SEC.challenge * 1000
    expect((await call({ action: 'passkey-login', passkey: b })).status).toBe(400)
  })
  it('确认只对当前这一项操作有效', async () => {
    const a = grant()
    const ok = phone.answer(await challenge({ action: 'write-challenge', ...a }))
    for (const other of [{ ...a, args: { ...a.args, days: 366 } }, { ...a, args: { ...a.args, uid: 'u2' } }, { ...a, opId: grant().opId }, { ...a, op: 'ban' }]) {
      expect((await call({ action: 'write', ...other, passkey: ok })).status).toBe(400)
    }
    expect((await call({ action: 'passkey-login', passkey: ok })).status).toBe(400)
    expect((await call({ action: 'write', ...a, passkey: phone.answer(await challenge()) })).status).toBe(400)
    expect((await call({ action: 'write', ...a, passkey: ok })).status).toBe(200)
    // 不用等下一个码，可以连续操作
    const b = grant()
    expect((await call({ action: 'write', ...b, passkey: phone.answer(await challenge({ action: 'write-challenge', ...b })) })).status).toBe(200)
    expect((await call({ action: 'write-challenge', ...grant({ args: { uid: 'u1', days: 999, note: 'x' } }) })).status).toBe(400)
  })
  it('没登录拿不到操作质询，也不能绑定 / 查看 / 移除设备', async () => {
    session = ''
    for (const action of ['write-challenge', 'write', 'passkeys', 'passkey-add', 'passkey-remove']) expect((await call({ action, ...grant() })).status, action).toBe(401)
  })
  it('绑定必须有没用过的动态码，最多 5 台，只收标准公钥', async () => {
    const d = device('d2')
    for (const c of [undefined, wrong(), code()]) expect((await call({ action: 'passkey-add', id: d.id, key: d.key, code: c })).status).toBe(400)
    const weak = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ type: 'spki', format: 'der' }).toString('base64url')
    for (const key of ['AAAA', weak]) expect((await call({ action: 'passkey-add', id: 'x', key, code: code() })).status).toBe(400)
    for (let i = 2; i <= 5; i++) expect((await bind(device(`d${i}`))).status).toBe(200)
    expect((await bind(device('d6'))).status).toBe(409)
  })
  it('移除后立即失效；更换密钥后全部失效', async () => {
    const stale = phone.answer(await challenge())
    expect((await call({ action: 'passkey-remove', id: phone.id })).status).toBe(200)
    expect((await call({ action: 'passkey-remove', id: phone.id })).status).toBe(404)
    expect((await call({ action: 'passkey-login', passkey: stale })).status).toBe(400)
    expect((await bind(phone)).status).toBe(200)
    handle = createAdminHandler({ ...cfg, sessionSecret: 'n'.repeat(40) }, ports, { now: () => clock })
    expect((await call({ action: 'passkey-login', passkey: phone.answer(await challenge()) })).body.error).toContain('没有绑定')
  })
  it('数据库出错时拒绝；普通用户无权执行', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const a = phone.answer(await challenge())
    ports.rpc.mockImplementation(async (x: string, y: J) => { if (x === 'consume_rate_limit') throw new Error('down'); return rpc(x, y) })
    expect((await call({ action: 'passkey-login', passkey: a })).status).toBe(503)
    log.mockRestore()
    const sig = 'public.admin_passkey(text,text,jsonb)'
    expect((await su<J>(db, `SELECT has_function_privilege('anon', '${sig}', 'EXECUTE') AS a, has_function_privilege('authenticated', '${sig}', 'EXECUTE') AS b,
      has_table_privilege('authenticated', 'private.admin_passkeys', 'SELECT') AS c`))[0]).toEqual({ a: false, b: false, c: false })
  })
})

describe('动态码与配置', () => {
  it('符合 RFC 6238 测试向量', () => {
    expect(totpAt(cfg.totpSecret, 1)).toBe('287082')
    expect(matchTotp(cfg.totpSecret, '287082', 59000)).toBe(1)
    expect(matchTotp(cfg.totpSecret, '287082', 59000 + 90000)).toBeNull()
  })
  it('缺任何一项或密钥太短都视为未配置', () => {
    const env = { ADMIN_ORIGIN: ORIGIN, ADMIN_UID: 'boss', ADMIN_EMAIL: cfg.email, ADMIN_TOTP_SECRET: cfg.totpSecret, ADMIN_SESSION_SECRET: cfg.sessionSecret }
    expect(readAdminConfig(env)).toEqual(cfg)
    for (const k of Object.keys(env)) expect(readAdminConfig({ ...env, [k]: '' }), k).toBeNull()
    expect(readAdminConfig({ ...env, ADMIN_TOTP_SECRET: 'ABCD' })).toBeNull()
    expect(readAdminConfig({ ...env, ADMIN_ORIGIN: 'http://admin.example.test' })).toBeNull()
  })
})

describe('CloudBase 邮箱登录', () => {
  const run = (replies: [number, J][]) => {
    const f = vi.fn(async () => { const [s, b] = replies.shift()!; return new Response(JSON.stringify(b), { status: s }) })
    const verifyToken = vi.fn(async () => 'boss')
    return { f, verifyToken, auth: createGatewayAuth({ envId: 'env', verifyToken, fetch: f as unknown as typeof fetch }) }
  }
  it('验证码换令牌后必须再验签取 uid', async () => {
    const { auth, verifyToken } = run([[200, { verification_token: 'vt' }], [200, { access_token: 'at' }]])
    expect(await auth.verifyCode('a@b.test', 'id', '1')).toBe('boss')
    expect(verifyToken).toHaveBeenCalledWith('Bearer at')
  })
  it('删除本人账号：验证码凭证换临时授权，带本人令牌删除；任一步失败都抛出', async () => {
    const start: [number, J][] = [[200, { verification_token: 'vt' }], [200, { access_token: 'at' }]]
    const good = run([...start, [200, { sudo_token: 's/t' }], [200, {}]])
    await (await good.auth.verifyOwner('a@b.test', 'id', '1'))!.deleteAccount()
    const [sudo, del] = (good.f.mock.calls as unknown as [string, RequestInit][]).slice(2)
    expect(sudo[0]).toMatch(/\/auth\/v1\/user\/sudo$/)
    expect(sudo[1]).toMatchObject({ method: 'POST', body: JSON.stringify({ verification_token: 'vt' }), headers: { Authorization: 'Bearer at' } })
    expect(del[0]).toMatch(/\/auth\/v1\/user\/me\?sudo_token=s%2Ft$/)
    expect(del[1]).toMatchObject({ method: 'DELETE', headers: { Authorization: 'Bearer at' } })
    const noSudo = run([...start, [403, { error: 'permission_denied' }]])
    await expect((await noSudo.auth.verifyOwner('a@b.test', 'id', '1'))!.deleteAccount()).rejects.toThrow('sudo: 403')
    expect(noSudo.f).toHaveBeenCalledTimes(3)
    await expect((await run([...start, [200, { sudo_token: 's' }], [500, {}]]).auth.verifyOwner('a@b.test', 'id', '1'))!.deleteAccount()).rejects.toThrow('delete account: 500')
  })
  it('验证码错误返回 null，上游故障抛出', async () => {
    const bad = run([[400, { error: 'invalid' }]])
    expect(await bad.auth.verifyCode('a@b.test', 'id', '1')).toBeNull()
    expect(bad.verifyToken).not.toHaveBeenCalled()
    await expect(run([[500, {}]]).auth.verifyCode('a@b.test', 'id', '1')).rejects.toThrow()
    await expect(run([[429, {}]]).auth.sendCode('a@b.test')).rejects.toThrow('429')
  })
})

describe('HTTP 壳', () => {
  async function serve<T>(h: unknown, fn: (url: string) => Promise<T>): Promise<T> {
    const s = createServer(h) as http.Server
    await new Promise<void>((ok) => { s.listen(0, '127.0.0.1', ok) })
    try { return await fn(`http://127.0.0.1:${(s.address() as AddressInfo).port}/`) } finally {
      s.closeAllConnections()
      await new Promise((ok) => { s.close(ok) })
    }
  }
  it('页面带严格安全头，只能连自己的域名', () => {
    const { html, headers } = buildPage()
    expect(html).toContain('与链后台')
    const csp = headers['Content-Security-Policy']
    expect(csp).toContain("default-src 'none'")
    expect(csp).toContain("connect-src 'self';")
    expect(csp).toContain("frame-ancestors 'none'")
    expect(csp).not.toContain('unsafe')
    expect(headers).toMatchObject({ 'Cross-Origin-Opener-Policy': 'same-origin', 'X-Frame-Options': 'DENY', 'Cache-Control': 'no-store' })
  })
  it('配色取自主站，深色跟随系统，用到的变量都有定义', () => {
    const { html } = buildPage()
    const css = /<style>([\s\S]*?)<\/style>/.exec(html)![1]
    const site = readFileSync(resolve(__dirname, '../../src/styles/tokens.css'), 'utf8')
    const [light, dark] = ['light', 'dark'].map((t) => /--surface:(#\w+)/.exec(site.slice(site.indexOf(`[data-theme="${t}"]{`)))![1])
    const [head, night] = css.split('@media (prefers-color-scheme: dark)')
    expect(head).toContain(`--surface:${light}`)
    expect(night).toContain(`--surface:${dark}`)
    // 手机状态栏颜色要与顶栏一致
    for (const c of [light, dark]) expect(html).toContain(`name="theme-color" content="${c}"`)
    const used = new Set([...css.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]))
    expect([...used].filter((v) => !css.includes(`${v}:`))).toEqual([])
  })
  it('不开放跨域；接口地址不提供页面', async () => {
    await serve(handle, async (url) => {
      for (const o of [ORIGIN, 'https://example.test']) {
        const r = await fetch(url, { method: 'POST', headers: { Origin: o }, body: '{"action":"status"}' })
        expect([r.status, r.headers.get('access-control-allow-origin')]).toEqual([o === ORIGIN ? 200 : 403, null])
      }
      for (const method of ['GET', 'OPTIONS']) expect((await fetch(url, { method })).status).toBe(405)
    })
  })
  it('转发函数：原样带来源与 Cookie，回传状态与 Set-Cookie，只收 POST', async () => {
    await serve(handle, async (url) => {
      const send = (origin: string | null, body: J, cookie = '') => forward(new Request('https://admin.example.test/admin-console', {
        method: 'POST', body: JSON.stringify(body), headers: { ...(origin && { Origin: origin }), ...(cookie && { Cookie: cookie }) } }), url) as Promise<Response>
      const a = await send(ORIGIN, { action: 'send', email: cfg.email })
      expect(a.status).toBe(200)
      const [c] = a.headers.getSetCookie()
      expect(c).toMatch(/HttpOnly; SameSite=Strict$/)
      const b = await send(ORIGIN, { action: 'code', code: '111111' }, c.split(';')[0])
      expect((await b.json() as J).stage).toBe('totp')
      expect(b.headers.getSetCookie()).toHaveLength(2)
      for (const o of [null, 'https://example.test']) expect((await send(o, { action: 'status' })).status).toBe(403)
      expect((await forward(new Request('https://admin.example.test/'), url)).status).toBe(405)
    })
    expect((await forward(new Request('https://admin.example.test/', { method: 'POST', body: '{}' }), 'http://127.0.0.1:1/')).status).toBe(502)
  })
  it('运行时没有 getSetCookie 时也能拆出多个 Cookie', () => {
    const list = ['__Secure-a=1; Expires=Wed, 23 Dec 2026 00:00:00 GMT; HttpOnly', '__Secure-b=; Max-Age=0']
    expect(setCookies({ get: () => list.join(', ') })).toEqual(list)
    expect(setCookies({ get: () => null })).toEqual([])
  })
  it('拒绝其他方法、坏内容、过大内容；未配置时 503', async () => {
    await serve(handle, async (url) => {
      const post = async (body: string) => (await fetch(url, { method: 'POST', headers: { Origin: ORIGIN }, body })).status
      expect((await fetch(url, { method: 'DELETE' })).status).toBe(405)
      expect(await post('{')).toBe(400)
      expect(await post('[]')).toBe(400)
      expect(await post(JSON.stringify({ action: 'status', x: 'y'.repeat(9000) }))).toBe(413)
      expect(await post(JSON.stringify({ action: 'status' }))).toBe(200)
    })
    await serve(null, async (url) => { expect((await fetch(url)).status).toBe(503) })
  })
})
