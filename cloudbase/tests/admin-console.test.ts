/**
 * 本地管理页（scripts/admin）：SQL 契约 + 服务端防护，全部跑在 PGlite 上。
 */
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, openDb, su } from './harness'
// @ts-expect-error 运维脚本为 .mjs，无类型声明
import { createAdminServer } from '../../scripts/admin/server.mjs'
// @ts-expect-error 同上
import { lit } from '../../scripts/admin/queries.mjs'

type J = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const TOKEN = 'test-token'
let db: PGlite
let server: http.Server
let port = 0
let n = 0
const newOp = () => `op-0000000000000000-${++n}`

/** 用 node:http 而不是 fetch：需要伪造 Host / Origin */
function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: J }> {
  return new Promise((ok, fail) => {
    const req = http.request({
      host: '127.0.0.1', port, path: `/api/${path}`, method,
      headers: { 'X-Admin-Token': TOKEN, Origin: `http://127.0.0.1:${port}`, ...headers },
    }, (res) => {
      let text = ''
      res.on('data', (c) => { text += c })
      res.on('end', () => ok({ status: res.statusCode!, json: JSON.parse(text) }))
    })
    req.on('error', fail)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}
const get = (path: string) => call('GET', path)
const post = (name: string, body: J) => call('POST', name, { opId: newOp(), note: '测试', ...body })
const daysLeft = async (uid: string) =>
  Number((await su<J>(db, `SELECT extract(epoch FROM expires_at - now()) / 86400 AS d FROM entitlements WHERE user_id = $1`, [uid]))[0].d)

beforeAll(async () => {
  db = await openDb()
  for (const u of ['u1', 'u2', 'u3', 'u4', 'u5']) await makeUser(db, u)
  await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, paid_at) VALUES
    ('o1','u3','plus_monthly',1500,'wechat','paid','k1',now()), ('c1','unassigned','plus_monthly',0,'redeem','pending','SECRETCODE',NULL)`)
  const adapter = {
    mode: 'demo', label: 'test',
    run: async (sql: string) => { const r = await db.query<J>(sql); return r.rows[0] ? Object.values(r.rows[0])[0] : null },
  }
  server = createAdminServer(adapter, TOKEN)
  await new Promise<void>((ok) => { server.listen(0, '127.0.0.1', ok) })
  port = (server.address() as AddressInfo).port
})
afterAll(async () => {
  await new Promise((ok) => { server.close(ok) })
  await db.close()
})

describe('服务端防护', () => {
  it('没有口令 / 口令错误一律 401', async () => {
    expect((await call('GET', 'users', undefined, { 'X-Admin-Token': '' })).status).toBe(401)
    expect((await call('GET', 'users', undefined, { 'X-Admin-Token': 'x'.repeat(TOKEN.length) })).status).toBe(401)
  })
  it('Host 不是 127.0.0.1 时拒绝（DNS 重绑定）', async () => {
    expect((await call('GET', 'users', undefined, { Host: `evil.test:${port}` })).status).toBe(403)
  })
  it('写操作拒绝其他来源与 GET', async () => {
    expect((await call('POST', 'ban', { uid: 'u1' }, { Origin: 'https://evil.test' })).status).toBe(403)
    expect((await get('ban?uid=u1')).status).toBe(404)
    expect((await get('constructor')).status).toBe(404)
  })
})

describe('读取', () => {
  it('全部只读接口可执行', async () => {
    for (const p of ['overview', 'users', 'orders', 'feedback', 'errors', 'ops', 'user?uid=u1']) {
      const r = await get(p)
      expect(r.status, `${p} ${JSON.stringify(r.json)}`).toBe(200)
    }
    expect((await get('user?uid=nobody')).status).toBe(404)
  })
  it('搜索按字面匹配，通配符与引号不越界', async () => {
    const find = async (q: string) => (await get(`users?q=${encodeURIComponent(q)}`)).json.data.length
    expect(await find('U1@example')).toBe(1)
    expect(await find('%')).toBe(0)
    expect(await find(`' OR 1=1 --`)).toBe(0)
    expect(lit(`a'b`)).toBe(`'a''b'`)
  })
  it('不返回未使用的兑换码', async () => {
    expect(JSON.stringify((await get('orders')).json)).not.toMatch(/SECRETCODE|c1/)
  })
})

describe('延长会员', () => {
  it('新开从现在算，续期从到期日叠加，年付不会被缩短', async () => {
    expect((await post('grant', { uid: 'u1', days: 30 })).status).toBe(200)
    expect(await daysLeft('u1')).toBeCloseTo(30, 1)
    await su(db, `UPDATE entitlements SET plan_id = 'plus_yearly', source = 'order', expires_at = now() + interval '200 days' WHERE user_id = 'u1'`)
    await post('grant', { uid: 'u1', days: 30 })
    expect(await daysLeft('u1')).toBeCloseTo(230, 1)
    expect((await su<J>(db, `SELECT plan_id, source FROM entitlements WHERE user_id = 'u1'`))[0]).toEqual({ plan_id: 'plus_yearly', source: 'order' })
  })
  it('已到期的从现在重新算', async () => {
    await su(db, `INSERT INTO entitlements (user_id, plan_id, expires_at) VALUES ('u2','plus_yearly', now() - interval '50 days')`)
    await post('grant', { uid: 'u2', days: 10 })
    expect(await daysLeft('u2')).toBeCloseTo(10, 1)
  })
  it('同一操作编号重发只生效一次', async () => {
    const body = { uid: 'u4', days: 30, opId: newOp() }
    expect((await post('grant', body)).status).toBe(200)
    expect((await post('grant', body)).status).toBe(200)
    expect(await daysLeft('u4')).toBeCloseTo(30, 1)
    expect(await su(db, `SELECT 1 FROM audit_log WHERE action = 'admin_grant' AND uid = 'u4'`)).toHaveLength(1)
  })
  it('拒绝不存在的用户、非法天数、空原因、注入', async () => {
    expect((await post('grant', { uid: 'nobody', days: 30 })).status).toBe(409)
    for (const bad of [{ days: 0 }, { days: 1.5 }, { days: '30' }, { note: ' ' }, { uid: `u1';--` }]) {
      expect((await post('grant', { uid: 'u1', days: 30, ...bad })).status).toBe(400)
    }
  })
  it('原因里的引号与美元符号原样保存', async () => {
    const note = `补偿 'x'; $$ DROP $adm_1$ \\`
    expect((await post('grant', { uid: 'u5', days: 1, note })).status).toBe(200)
    expect((await su<J>(db, `SELECT detail->>'note' AS v FROM audit_log WHERE uid = 'u5' AND action = 'admin_grant'`))[0].v).toBe(note)
  })
})

describe('封禁与退款', () => {
  it('封禁对没有安全记录的用户也生效，可解除', async () => {
    const banned = async () => (await su<J>(db, `SELECT banned_until > now() AS b FROM user_security WHERE user_id = 'u2'`))[0]?.b
    expect((await post('ban', { uid: 'u2', days: 7 })).status).toBe(200)
    expect(await banned()).toBe(true)
    expect((await get('users?filter=banned')).json.data.map((u: J) => u.uid)).toEqual(['u2'])
    expect((await post('ban', { uid: 'u2', days: null })).status).toBe(200)
    expect((await post('unban', { uid: 'u2' })).status).toBe(200)
    expect(await banned()).toBeFalsy()
    expect((await post('unban', { uid: 'u2' })).status).toBe(409)
  })
  it('部分退款保留会员，全额退款终止会员，超额与非现金订单被拒', async () => {
    await post('grant', { uid: 'u3', days: 30 })
    expect((await post('refund', { orderId: 'o1', cents: 500 })).json.data.detail.full_refund).toBe(false)
    expect(await daysLeft('u3')).toBeGreaterThan(29)
    expect((await post('refund', { orderId: 'o1', cents: 1500 })).status).toBe(409)
    expect((await post('refund', { orderId: 'o1', cents: 1000 })).json.data.detail).toMatchObject({ full_refund: true, downgraded: true })
    expect(await daysLeft('u3')).toBeLessThanOrEqual(0)
    expect((await post('refund', { orderId: 'c1', cents: 1 })).status).toBe(409)
  })
  it('异常收款：可筛选，标记一次后消失，没有异常的订单不能标记', async () => {
    await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, raw_callback) VALUES
      ('x1','u3','plus_monthly',1500,'wechat','failed','kx1','{"unfulfilled":{"reason":"amount_mismatch","paid_cents":1}}')`)
    const ids = async () => (await get('orders?filter=unfulfilled')).json.data.map((o: J) => o.id)
    expect(await ids()).toEqual(['x1'])
    expect((await post('resolve', { orderId: 'x1' })).status).toBe(200)
    expect(await ids()).toEqual([])
    expect((await post('resolve', { orderId: 'x1' })).status).toBe(409)
    expect((await post('resolve', { orderId: 'o1' })).status).toBe(409)
  })
})
