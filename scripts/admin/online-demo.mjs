#!/usr/bin/env node
/**
 * 线上后台的本地演示：跑真实的页面与登录逻辑，数据用 PGlite 假数据，不联网、不发邮件。
 *   node scripts/admin/online-demo.mjs   → http://localhost:4601/（接口在 4602，经同一份转发函数）
 * 邮箱 admin@example.test，邮箱验证码 123456，动态码每 30 秒打印在终端。
 */
import http from 'node:http'
import { createRequire } from 'node:module'
import { forward } from '../../admin-web/edge-functions/admin-console.js'
import { buildPage } from './build-web.mjs'
import { openDemo } from './db.mjs'
import { lit } from './queries.mjs'

const require = createRequire(import.meta.url)
const { createAdminHandler, totpAt } = require('../../cloudbase/functions/admin-console/admin-core.js')
const { createServer } = require('../../cloudbase/functions/admin-console/index.js')

const PORT = 4601
const ORIGIN = `http://localhost:${PORT}`
const API_PORT = 4602
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'
const db = await openDemo()

const sqlValue = (v) => {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number') return String(v)
  return lit(typeof v === 'object' ? JSON.stringify(v) : v)
}
/** 线上 SDK 会把库函数的 NULL 变成 {}，演示照样模拟 */
const rpc = async (name, args) =>
  (await db.run(`SELECT public.${name}(${Object.entries(args).map(([k, v]) => `${k} => ${sqlValue(v)}`).join(', ')}) AS v`)) ?? {}

const handler = createAdminHandler({
  origin: ORIGIN,
  uid: '100001',
  email: 'admin@example.test',
  totpSecret: SECRET,
  sessionSecret: 'demo-session-secret-demo-session-secret',
}, {
  sendCode: async () => 'demo',
  verifyCode: async (_email, _id, code) => (code === '123456' ? '100001' : null),
  rpc,
  notify: async (subject, text) => console.log(`（演示）此处会发邮件：${subject}\n${text}`),
  // 演示不碰渠道。原因写「超时」可以看没收到结果的样子
  refund: async (no) => {
    const t = await rpc('admin_refund_target', { p_refund_no: no })
    if (t.note === '超时') throw new Error('演示：没有收到渠道回复')
    return { ok: true, data: await rpc('admin_refund_finish', { p_refund_no: no, p_refund_id: 'DEMO' }) }
  },
})

createServer(handler).listen(API_PORT, 'localhost')
const page = buildPage()
http.createServer(async (req, res) => {
  if (req.url === '/admin-console') {
    const chunks = []
    for await (const c of req) chunks.push(c)
    const body = chunks.length ? Buffer.concat(chunks) : undefined
    const r = await forward(new Request(ORIGIN + req.url, { method: req.method, headers: req.headers, body }), `http://localhost:${API_PORT}/admin-console`)
    res.writeHead(r.status, { 'Content-Type': r.headers.get('content-type'), 'Set-Cookie': r.headers.getSetCookie() })
    return res.end(await r.text())
  }
  res.writeHead(200, { ...page.headers, 'Content-Type': 'text/html; charset=utf-8' })
  res.end(page.html)
}).listen(PORT, 'localhost', () => {
  console.log(`演示后台：${ORIGIN}/  邮箱 admin@example.test  邮箱验证码 123456`)
  const show = () => console.log(`动态码 ${totpAt(SECRET, Math.floor(Date.now() / 30000))}`)
  show()
  setInterval(show, 30000)
})
