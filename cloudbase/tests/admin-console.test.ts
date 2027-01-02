/**
 * 本地管理页（scripts/admin）：SQL 契约 + 服务端防护，全部跑在 PGlite 上。
 */
import http from 'node:http'
import { generateKeyPairSync } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { AddressInfo } from 'node:net'
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { makeUser, openDb, su } from './harness'
// @ts-expect-error 运维脚本为 .mjs，无类型声明
import { createAdminServer } from '../../scripts/admin/server.mjs'
// @ts-expect-error 同上
import { diagReads, lit, reads, writes } from '../../scripts/admin/queries.mjs'

type J = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
const TOKEN = 'test-token'
let db: PGlite
let server: http.Server
let port = 0
let n = 0
const newOp = () => `op-0000000000000000-${++n}`

/** 用 node:http 而不是 fetch：需要伪造 Host / Origin */
function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}, toPort = port): Promise<{ status: number; json: J }> {
  return new Promise((ok, fail) => {
    const req = http.request({
      host: '127.0.0.1', port: toPort, path: `/api/${path}`, method,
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

describe('页面文件', () => {
  const page = async (path: string) => { const r = await fetch(`http://127.0.0.1:${port}${path}`); return { status: r.status, type: r.headers.get('content-type'), text: await r.text() } }

  it('页面引用的样式、脚本、字体都能取到，配色用的是主站那一份', async () => {
    const html = (await page('/')).text
    const refs = [...html.matchAll(/(?:href|src)="(\/[^"]+)"/g)].map((m) => m[1])
    expect(refs).toContain('/tokens.css')
    for (const path of refs) expect((await page(path)).status, path).toBe(200)
    // 样式里用到的变量主站都有定义，主站改名时这里会先报错
    const tokens = (await page('/tokens.css')).text
    const used = new Set([...(await page('/style.css')).text.matchAll(/var\((--[\w-]+)/g)].map((m) => m[1]))
    expect([...used].filter((v) => !tokens.includes(`${v}:`))).toEqual([])
  })

  it('字体路径取不到别的文件', async () => {
    for (const path of ['/fonts/..%2f..%2fpackage.json', '/fonts/gf/none.woff2', '/fonts/']) expect((await page(path)).status, path).toBe(404)
  })
})

describe('读取', () => {
  it('全部只读接口可执行', async () => {
    for (const p of ['overview', 'health', 'users', 'orders', 'feedback', 'errors', 'ops', 'user?uid=u1']) {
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

describe('重置 AI 试用', () => {
  const consume = async (uid: string) => (await su<J>(db, `SELECT public.consume_ai_access($1) AS r`, [uid]))[0].r

  beforeAll(async () => { for (const u of ['t1', 't2', 't3']) await makeUser(db, u) })

  it('用完的重置后能重新用满，老账号保底次数不变，重试不会再次清零', async () => {
    await su(db, `INSERT INTO ai_trial_usage (user_id, used, limit_floor) VALUES ('t1', 30, 30)`)
    expect((await consume('t1')).ok).toBe(false)
    const body = { uid: 't1', opId: newOp() }
    expect((await post('trial-reset', body)).json.data.detail).toMatchObject({ used: 30, limit: 30, note: '测试' })
    expect(await consume('t1')).toMatchObject({ ok: true, used: 1, limit: 30 })
    expect((await post('trial-reset', body)).status).toBe(200)
    expect((await get('user?uid=t1')).json.data).toMatchObject({ ai_trial: 1 })
  })
  it('注销前用过的次数也一起清掉', async () => {
    await su(db, `INSERT INTO private.ai_trial_kept (uid_hash, used, limit_floor) VALUES (private.uid_hash('t2'), 10, 0)`)
    expect((await post('trial-reset', { uid: 't2' })).status).toBe(200)
    expect(await consume('t2')).toMatchObject({ ok: true, used: 1, limit: 10 })
  })
  it('没用过的、不存在的、没填原因的都拒绝', async () => {
    expect((await post('trial-reset', { uid: 't3' })).json.error).toContain('无需重置')
    expect((await post('trial-reset', { uid: 'nobody' })).status).toBe(409)
    expect((await post('trial-reset', { uid: 't1', note: '' })).status).toBe(400)
  })
  it('标记与取消内部账号：不能重复，概览随之变化', async () => {
    const count = async () => (await get('overview')).json.data.internal
    expect((await post('mark_internal', { uid: 'u5' })).status).toBe(200)
    expect(await count()).toBe(1)
    expect((await get('users?filter=internal')).json.data).toMatchObject([{ uid: 'u5', internal: true }])
    expect((await post('mark_internal', { uid: 'u5' })).status).toBe(409)
    expect((await post('unmark_internal', { uid: 'u5' })).status).toBe(200)
    expect((await post('unmark_internal', { uid: 'u5' })).status).toBe(409)
    expect(await count()).toBe(0)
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
  it('站内回信：关联了账号才能回，正文里的引号与标签原样保存', async () => {
    const [{ id }] = await su<J>(db, `INSERT INTO feedback_messages (message) VALUES ('有问题') RETURNING id`)
    expect((await post('reply', { feedbackId: id, reply: '你好' })).status).toBe(409)
    await su(db, `INSERT INTO private.feedback_threads (feedback_id, user_id) VALUES ($1, 'u2')`, [id])
    const reply = `it's $$ok$$ <b>`
    expect((await post('reply', { feedbackId: id, reply })).status).toBe(200)
    expect((await get('feedback')).json.data.find((f: J) => f.id === id)).toMatchObject({ uid: 'u2', reply })
    expect((await post('reply', { feedbackId: id, reply: '' })).status).toBe(400)
    await su(db, `INSERT INTO private.feedback_images VALUES ($1, 2, 'u2', 'image/webp', 'abc')`, [id])
    expect((await get(`feedback_image?id=${id}&n=2`)).json.data).toEqual({ mime: 'image/webp', data: 'YWJj' })
    expect((await get(`feedback_image?id=${id}&n=1`)).status).toBe(404)
    expect((await get(`feedback_image?id=${id}&n=9`)).status).toBe(400)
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

describe('已注销的账号', () => {
  it('不能延长会员或标为内部', async () => {
    await su(db, `INSERT INTO private.closed_accounts (uid_hash) VALUES (private.uid_hash('u5'))`)
    const ent = () => su(db, `SELECT * FROM entitlements WHERE user_id = 'u5'`)
    const before = await ent()
    for (const [op, args] of [['grant', { days: 1 }], ['mark_internal', {}]] as const) {
      const r = await post(op, { uid: 'u5', ...args })
      expect(r.status).toBe(409)
      expect(r.json.error).toContain('已注销')
    }
    expect(await ent()).toEqual(before)
    expect(await su(db, `SELECT 1 FROM private.internal_accounts WHERE uid = 'u5'`)).toEqual([])
    await su(db, 'DELETE FROM private.closed_accounts')
  })
})

describe('与手机后台功能对齐', () => {
  const root = resolve(__dirname, '../..')
  const src = (f: string) => readFileSync(resolve(root, f), 'utf8')
  const core = src('cloudbase/_shared/admin-core.ts')

  it('手机后台有的页面与操作，本机都要有', () => {
    const views = [...core.match(/const VIEWS = new Set\(\[(.*?)\]\)/s)![1].matchAll(/'(\w+)'/g)].map((m) => m[1])
    const ops = [...core.slice(core.indexOf('const OPS')).matchAll(/^ {2}\['(\w+)', \{/gm)].map((m) => m[1])
    expect(views).toContain('diag')
    expect(ops).toContain('codes')
    expect(views.filter((v) => !(v in reads) && !(v in diagReads))).toEqual([])
    // 原路退款要先调渠道再登记，本机是单独的接口
    expect(ops).toContain('channel_refund')
    expect(src('scripts/admin/server.mjs')).toContain("name === 'channel-refund'")
    expect(ops.filter((o) => o !== 'channel_refund' && !(o in writes))).toEqual([])
  })
  it('时间线的事件种类两边一致', () => {
    const kinds = (f: string) => [...src(f).match(/const EVENTS = \{([\s\S]*?)\n\}/)![1].matchAll(/^ {2}(\w+):/gm)].map((m) => m[1])
    expect(kinds('scripts/admin/public/app.js')).toEqual(kinds('admin-web/app.js'))
  })

  it('注销且封禁中的账号：两边详情都提醒删除等于解封，本机列表不盖掉封禁标签', () => {
    for (const f of ['scripts/admin/public/app.js', 'admin-web/app.js']) expect(src(f)).toMatch(/u\.banned_until && h\('p', \{ class: 'bad' \}, '注意：账号还在封禁中/)
    expect(src('scripts/admin/public/app.js')).toContain("r.closed_at && tag('muted', '已注销'), r.banned_until ? tag('bad', '封禁中')")
  })

  it('用户诊断：时间线、异常提醒与设备', async () => {
    await su(db, `INSERT INTO error_logs (user_id, message, component) VALUES ('u1','boom','x')`)
    const { status, json } = await get('diag?uid=u1')
    expect(status).toBe(200)
    expect(json.data.events.map((e: J) => e.kind)).toEqual(expect.arrayContaining(['register', 'error']))
    expect(json.data.alerts.some((a: J) => a.text.includes('报错'))).toBe(true)
    expect(json.data.devices).toEqual([])
    expect((await get('diag?uid=nobody')).status).toBe(404)
    expect((await get('diag')).status).toBe(400)
  })

  it('兑换码：明文只在创建时返回，重试不多建，作废后不能再作废', async () => {
    const body = { plan: 'plus_monthly', count: 2, days: 30, opId: newOp() }
    const first = await post('codes', body)
    expect(first.status).toBe(200)
    const { codes } = first.json.data
    expect(codes).toHaveLength(2)
    for (const c of codes) expect(c).toMatch(/^[A-HJ-NP-Z2-9]{8}$/)
    expect((await post('codes', body)).json.data.codes).toEqual(codes)

    const listed = await get('codes')
    expect(listed.json.data.filter((c: J) => c.state === 'unused' && c.note === '测试')).toHaveLength(2)
    expect(JSON.stringify(listed.json)).not.toContain(codes[0])
    expect(JSON.stringify((await get('ops')).json)).not.toContain(codes[0])

    const target = listed.json.data.find((c: J) => c.tail === codes[0].slice(-4))
    expect((await post('void', { orderId: target.id })).status).toBe(200)
    expect((await get('codes')).json.data.find((c: J) => c.id === target.id).state).toBe('void')
    expect((await post('void', { orderId: target.id })).status).toBe(409)
  })
  it('兑换码参数越界或套餐不对时拒绝', async () => {
    const ok = { plan: 'plus_monthly', count: 1, days: 30 }
    expect((await post('codes', { ...ok, count: 11 })).status).toBe(400)
    expect((await post('codes', { ...ok, days: 366 })).status).toBe(400)
    expect((await post('codes', { ...ok, plan: 'free' })).status).toBe(409)
    // 真实付款订单不能当兑换码作废
    expect((await post('void', { orderId: 'o1' })).status).toBe(409)
  })
})

describe('一键原路退款：渠道确认退成才登记', () => {
  const realFetch = globalThis.fetch
  const envBefore = { ...process.env }
  let cloud: http.Server
  let cloudPort = 0
  let failReads = 0
  let sent: J[] = []
  let reply: (biz: J) => J = () => ({})
  const wx = (status: string) => () => ({ refund_id: 'wx-refund-1', status })
  const refund = (orderId: string, opId = newOp()) =>
    call('POST', 'channel-refund', { opId, orderId, note: '测试' }, { Origin: `http://127.0.0.1:${cloudPort}` }, cloudPort)
  const order = async (id: string) => (await su<J>(db, `SELECT status, refunded_cents, raw_callback->'refund' AS refund FROM orders WHERE id = $1`, [id]))[0]

  beforeAll(async () => {
    const k = generateKeyPairSync('rsa', {
      modulusLength: 2048, publicKeyEncoding: { type: 'spki', format: 'pem' }, privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
    })
    Object.assign(process.env, {
      WXPAY_APPID: 'app', WXPAY_MCHID: '1', WXPAY_SERIAL_NO: 'S', WXPAY_PRIVATE_KEY: k.privateKey, WXPAY_APIV3_KEY: 'k'.repeat(32),
      WXPAY_PUBLIC_KEY: k.publicKey, WXPAY_PUBLIC_KEY_ID: 'P', WXPAY_NOTIFY_URL: 'https://example.test/n',
      ALIPAY_APP_ID: 'app', ALIPAY_PRIVATE_KEY: k.privateKey, ALIPAY_PUBLIC_KEY: k.publicKey, ALIPAY_NOTIFY_URL: 'https://example.test/a',
    })
    // 渠道请求全部拦下，绝不外发
    globalThis.fetch = (async (_url: unknown, init: RequestInit) => {
      const raw = String(init.body)
      const form = raw.startsWith('{') ? null : new URLSearchParams(raw)
      const biz: J = form ? { method: form.get('method'), ...JSON.parse(form.get('biz_content')!) } : JSON.parse(raw)
      sent.push(biz)
      return new Response(JSON.stringify(reply(biz)), { status: 200 })
    }) as typeof fetch
    cloud = createAdminServer({
      mode: 'cloud', label: 'test',
      run: async (sql: string) => {
        if (failReads && sql.includes('audit_log') && sql.trimStart().startsWith('SELECT') && sent.length) { failReads--; throw new Error('连接超时') }
        const r = await db.query<J>(sql)
        return r.rows[0] ? Object.values(r.rows[0])[0] : null
      },
    }, TOKEN)
    await new Promise<void>((ok) => { cloud.listen(0, '127.0.0.1', ok) })
    cloudPort = (cloud.address() as AddressInfo).port
  })
  afterAll(async () => {
    globalThis.fetch = realFetch
    process.env = envBefore
    await new Promise((ok) => { cloud.close(ok) })
  })
  beforeEach(async () => {
    sent = []
    failReads = 0
    await su(db, `DELETE FROM orders WHERE id IN ('rw','ra')`)
    await su(db, `INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, paid_at) VALUES
      ('rw','u5','plus_monthly',1500,'wechat','paid','krw',now()), ('ra','u5','plus_monthly',1500,'alipay','paid','kra',now())`)
    await su(db, `INSERT INTO entitlements (user_id, plan_id, status, source, expires_at) VALUES ('u5','plus_monthly','active','order', now() + interval '60 days')
      ON CONFLICT (user_id) DO UPDATE SET plan_id = 'plus_monthly', status = 'active', expires_at = now() + interval '60 days'`)
  })

  it.each(['SUCCESS', 'PROCESSING'])('微信 %s：登记、扣这笔的天数、留下退款单号', async (status) => {
    reply = wx(status)
    expect((await refund('rw')).status).toBe(200)
    expect(await order('rw')).toMatchObject({ status: 'refunded', refunded_cents: 1500, refund: { out_refund_no: 'RF_rw', refund_id: 'wx-refund-1' } })
    expect(await daysLeft('u5')).toBeCloseTo(30, 1)
  })

  it.each(['CLOSED', 'ABNORMAL', ''])('微信「%s」：没退成，不登记也不扣会员', async (status) => {
    reply = wx(status)
    const r = await refund('rw')
    expect(r.status).toBe(502)
    expect(r.json.error).toContain('会员未变动')
    expect((await order('rw')).status).toBe('paid')
    expect(await daysLeft('u5')).toBeCloseTo(60, 1)
  })

  it('支付宝资金没变动：查到退款成功才登记，否则不登记', async () => {
    let status: string | undefined
    reply = (biz) => biz.method === 'alipay.trade.refund'
      ? { alipay_trade_refund_response: { code: '10000', fund_change: 'N', trade_no: 'ali-1' } }
      : { alipay_trade_fastpay_refund_query_response: { code: '10000', ...(status && { refund_status: status }) } }
    const opId = newOp()
    expect((await refund('ra', opId)).status).toBe(502)
    expect((await order('ra')).status).toBe('paid')
    expect(await daysLeft('u5')).toBeCloseTo(60, 1)

    status = 'REFUND_SUCCESS'
    expect((await refund('ra', opId)).status).toBe(200)
    expect((await order('ra')).status).toBe('refunded')
    // 两次用的是同一个退款单号，渠道不会重复退钱
    expect(new Set(sent.map((x) => x.out_request_no))).toEqual(new Set(['RF_ra']))
  })

  it('已完成但页面没收到结果：同一操作重试回成功，不再请求渠道、不重复扣天数', async () => {
    reply = wx('SUCCESS')
    const opId = newOp()
    failReads = 1
    expect((await refund('rw', opId)).status).toBe(502)
    expect((await order('rw')).status).toBe('refunded')
    const again = await refund('rw', opId)
    expect(again.status).toBe(200)
    expect(again.json.data.detail.full_refund).toBe(true)
    expect(sent).toHaveLength(1)
    expect(await daysLeft('u5')).toBeCloseTo(30, 1)
    // 换一个操作编号则明确告知已退过
    expect((await refund('rw')).status).toBe(409)
  })

  it('原因为空：先被拒绝，不会先退了钱', async () => {
    const r = await call('POST', 'channel-refund', { opId: newOp(), orderId: 'rw', note: '' }, { Origin: `http://127.0.0.1:${cloudPort}` }, cloudPort)
    expect(r.status).toBe(400)
    expect(sent).toHaveLength(0)
  })

  it('演示模式不能真实退款', async () => {
    expect((await post('channel-refund', { orderId: 'rw' })).status).toBe(400)
    expect(sent).toHaveLength(0)
  })
})
