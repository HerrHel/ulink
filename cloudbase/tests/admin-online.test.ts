/**
 * 线上只读管理后台（admin-console 云函数）：admin_read 契约 + 登录边界 + HTTP 壳。
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createAdminHandler, createGatewayAuth, matchTotp, readAdminConfig, seal, totpAt, TTL_SEC,
  type AdminConfig, type AdminPorts, type AdminResponse,
} from '../_shared/admin-core'
import { makeUser, openDb, su } from './harness'
// @ts-expect-error 运维脚本为 .mjs，无类型声明
import { reads } from '../../scripts/admin/queries.mjs'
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
  await su(db, `INSERT INTO feedback_messages (message, contact, app_version) VALUES ('你好','','1')`)
  await su(db, `INSERT INTO error_logs (message, component) VALUES ('boom','x'), ('boom','x')`)
  await su(db, `INSERT INTO usage_ledger (user_id, metric, amount, period, kind) VALUES ('u1','ai.tokens.monthly',5,'t','settle')`)
})
afterAll(async () => { await db.close() })

/** 直接用真实 RPC（限流 / 审计 / 取数），只替换时钟、邮箱登录与发信 */
const rpc = async (name: string, args: J) => {
  const keys = Object.keys(args)
  const vals = keys.map((k) => (args[k] !== null && typeof args[k] === 'object' ? JSON.stringify(args[k]) : args[k]))
  return (await su<J>(db, `SELECT public.${name}(${keys.map((k, i) => `${k} => $${i + 1}`).join(', ')}) AS v`, vals))[0].v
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
    notifyLogin: vi.fn(async () => {}),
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
      ['feedback', {}, {}],
      ['errors', {}, {}],
    ]
    for (const [view, a, b] of cases) {
      expect(await rpc('admin_read', { p_view: view, ...b }), `${view} ${JSON.stringify(a)}`).toEqual(await local(reads[view](a)))
    }
  })
  it('不泄露兑换码与 ip_hash，未知视图报错', async () => {
    for (const p_view of ['overview', 'users', 'orders', 'feedback', 'errors']) {
      expect(JSON.stringify(await rpc('admin_read', { p_view }))).not.toMatch(/SECRETCODE|ip_hash|idempotency/)
    }
    await expect(rpc('admin_read', { p_view: 'nope' })).rejects.toThrow('admin_read_unknown_view')
  })
  it('只读，且普通用户无权执行', async () => {
    const sig = 'public.admin_read(text,text,text,integer)'
    const [r] = await su<J>(db, `SELECT provolatile, has_function_privilege('anon', '${sig}', 'EXECUTE') AS a,
      has_function_privilege('authenticated', '${sig}', 'EXECUTE') AS b, has_function_privilege('service_role', '${sig}', 'EXECUTE') AS c
      FROM pg_proc WHERE oid = '${sig}'::regprocedure`)
    expect(r).toEqual({ provolatile: 's', a: false, b: false, c: true })
  })
})

describe('登录边界', () => {
  it('完整登录后可读数据，写审计并发提醒', async () => {
    expect((await call({ action: 'status' })).body.stage).toBe('email')
    await login()
    expect((await call({ action: 'overview' })).body.data).toMatchObject({ users: 4 })
    expect((await call({ action: 'user', q: 'nobody' })).status).toBe(404)
    expect(ports.notifyLogin).toHaveBeenCalledOnce()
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
    ports.notifyLogin.mockRejectedValue(new Error('smtp'))
    expect((await call({ action: 'totp', code: code() })).status).toBe(200)
    log.mockRestore()
  })
  it('没有任何写操作，参数越界被拒', async () => {
    await login()
    for (const action of ['grant', 'ban', 'refund', 'ops', 'constructor', '__proto__']) expect((await call({ action })).status).toBe(404)
    for (const bad of [{ offset: -1 }, { offset: '0' }, { q: 'x'.repeat(121) }, { q: {} }, { filter: 'x' }]) {
      expect((await call({ action: 'users', ...bad })).status).toBe(400)
    }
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
  it('页面带严格安全头且脚本不允许内联放行', async () => {
    await serve(handle, async (url) => {
      const r = await fetch(url)
      expect(await r.text()).toContain('与链后台')
      const csp = r.headers.get('content-security-policy')!
      expect(csp).toContain("default-src 'none'")
      expect(csp).not.toContain('unsafe')
      expect(csp).toContain("frame-ancestors 'none'")
      expect(r.headers.get('cross-origin-opener-policy')).toBe('same-origin')
      expect(r.headers.get('x-frame-options')).toBe('DENY')
      expect(r.headers.get('cache-control')).toBe('no-store')
    })
  })
  it('拒绝其他方法、坏内容、过大内容；未配置时 503', async () => {
    await serve(handle, async (url) => {
      const post = async (body: string) => (await fetch(url, { method: 'POST', headers: { Origin: ORIGIN }, body })).status
      expect((await fetch(url, { method: 'DELETE' })).status).toBe(405)
      expect(await post('{')).toBe(400)
      expect(await post('[]')).toBe(400)
      expect(await post(JSON.stringify({ action: 'status', x: 'y'.repeat(5000) }))).toBe(413)
      expect(await post(JSON.stringify({ action: 'status' }))).toBe(200)
    })
    await serve(null, async (url) => { expect((await fetch(url)).status).toBe(503) })
  })
})
