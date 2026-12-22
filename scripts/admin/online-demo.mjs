#!/usr/bin/env node
/**
 * 线上只读后台的本地演示：跑真实的页面与登录逻辑，数据用 PGlite 假数据，不联网、不发邮件。
 *   node scripts/admin/online-demo.mjs   → http://127.0.0.1:4601/admin-console
 * 邮箱 admin@example.test，邮箱验证码 123456，动态码每 30 秒打印在终端。
 */
import { createRequire } from 'node:module'
import { openDemo } from './db.mjs'
import { lit } from './queries.mjs'

const require = createRequire(import.meta.url)
const { createAdminHandler, totpAt } = require('../../cloudbase/functions/admin-console/admin-core.js')
const { createServer } = require('../../cloudbase/functions/admin-console/index.js')

const PORT = 4601
const SECRET = 'JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP'
const db = await openDemo()

const sqlValue = (v) => {
  if (v === null || v === undefined) return 'NULL'
  if (typeof v === 'number') return String(v)
  return lit(typeof v === 'object' ? JSON.stringify(v) : v)
}
const rpc = (name, args) =>
  db.run(`SELECT public.${name}(${Object.entries(args).map(([k, v]) => `${k} => ${sqlValue(v)}`).join(', ')}) AS v`)

const handler = createAdminHandler({
  origin: `http://127.0.0.1:${PORT}`,
  uid: '100001',
  email: 'admin@example.test',
  totpSecret: SECRET,
  sessionSecret: 'demo-session-secret-demo-session-secret',
}, {
  sendCode: async () => 'demo',
  verifyCode: async (_email, _id, code) => (code === '123456' ? '100001' : null),
  rpc,
  notifyLogin: async () => console.log('（演示）此处会发登录提醒邮件'),
})

createServer(handler).listen(PORT, '127.0.0.1', () => {
  console.log(`演示后台：http://127.0.0.1:${PORT}/admin-console  邮箱 admin@example.test  邮箱验证码 123456`)
  const show = () => console.log(`动态码 ${totpAt(SECRET, Math.floor(Date.now() / 30000))}`)
  show()
  setInterval(show, 30000)
})
