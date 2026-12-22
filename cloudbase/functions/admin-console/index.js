/**
 * admin-console — 线上只读管理后台（手机用），HTTP 云函数
 *
 * 登录、会话、取数逻辑全部在 admin-core.js（真源 cloudbase/_shared/admin-core.ts，
 * scripts/build-fn-assets.mjs 派生，勿手改）；本文件只做 HTTP 收发与端口接线。
 * 只有两种请求：GET → 页面；POST → JSON 接口（同一路径，动作在 body.action）。
 * 部署与绑定步骤见 docs/ADMIN_CONSOLE.md。
 */
const http = require('http')
const { createAdminHandler, createGatewayAuth, readAdminConfig, verifyCbToken } = require('./admin-core.js')
const { renderPage, SECURITY_HEADERS } = require('./page.js')
const { SmtpSession, buildMime, withTimeout } = require('./smtp.js')

const ENV_ID = process.env.CLOUDBASE_ENV_ID || ''
const API_KEY = process.env.CLOUDBASE_APIKEY || ''
const BODY_LIMIT = 4096

let _db = null
function db() {
  if (_db) return _db
  const cloudbase = require('@cloudbase/node-sdk')
  _db = cloudbase.init({ env: ENV_ID, accessKey: API_KEY }).rdb()
  return _db
}

async function rpc(name, args) {
  const r = await db().rpc(name, args)
  if (!r || r.error) throw new Error(`${name}: ${(r && r.error && (r.error.message || r.error.code)) || 'rpc_error'}`)
  return r.data
}

async function sendLoginMail(to, at) {
  const from = process.env.SMTP_USER || ''
  const pass = process.env.SMTP_PASS || ''
  if (!from || !pass) throw new Error('smtp_not_configured')
  const when = at.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
  const text = `你的与链后台在 ${when}（北京时间）有一次登录。\n\n如果不是你本人，请立即在电脑上重新生成密钥（docs/ADMIN_CONSOLE.md「紧急停用」）。`
  const session = new SmtpSession({ host: 'smtp.exmail.qq.com', port: 465, user: from, pass })
  try {
    await withTimeout((async () => {
      await session.connect()
      await session.sendMail(from, to, buildMime('与链后台登录提醒', text, from, to, '', 'ulink.ren'))
      await session.quit()
    })(), 8000, 'SMTP')
  } finally {
    session.close()
  }
}

function createLiveHandler() {
  const config = readAdminConfig(process.env)
  if (!config || !ENV_ID || !API_KEY) return null
  const verifyToken = async (bearer) => {
    const r = await verifyCbToken(bearer, { envId: ENV_ID })
    return r.ok ? r.uid : null
  }
  return createAdminHandler(config, { rpc, notifyLogin: (at) => sendLoginMail(config.email, at), ...createGatewayAuth({ envId: ENV_ID, verifyToken }) })
}

/** handler 为 null 表示未配置：一律 503 */
function createServer(handler) {
  return http.createServer(async (req, res) => {
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, {
        ...SECURITY_HEADERS,
        'Content-Type': `${type}; charset=utf-8`,
        'Content-Length': Buffer.byteLength(body),
        ...extra,
      })
      res.end(body)
    }
    const json = (status, obj, extra) => send(status, 'application/json', JSON.stringify(obj), extra)
    try {
      if (!handler) return json(503, { error: '后台尚未配置' })
      if (req.method === 'GET') return send(200, 'text/html', renderPage())
      if (req.method !== 'POST') return json(405, { error: '不支持的请求' }, { Allow: 'GET, POST' })
      const chunks = []
      let size = 0
      for await (const c of req) {
        size += c.length
        if (size > BODY_LIMIT) return json(413, { error: '请求内容过大' }, { Connection: 'close' })
        chunks.push(c)
      }
      let body
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { body = null }
      if (!body || typeof body !== 'object' || Array.isArray(body)) return json(400, { error: '请求内容不对' })
      const out = await handler({ origin: req.headers.origin, cookie: req.headers.cookie, body })
      return json(out.status, out.body, out.cookies.length ? { 'Set-Cookie': out.cookies } : {})
    } catch (e) {
      console.error('[admin-console] unhandled:', e && e.message)
      if (!res.headersSent) json(500, { error: '服务出错' })
      else res.end()
    }
  })
}

module.exports = { createServer }

if (require.main === module) {
  const handler = createLiveHandler()
  if (!handler) console.error('[admin-console] 配置缺失或不合格，所有请求返回 503')
  createServer(handler).listen(Number(process.env.PORT) || 9000, () => console.log('[admin-console] listening'))
}
