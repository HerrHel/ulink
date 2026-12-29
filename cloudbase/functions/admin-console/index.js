/**
 * admin-console — 线上管理后台（手机用），HTTP 云函数
 *
 * 登录、会话、取数与写操作逻辑全部在 admin-core.js（真源 cloudbase/_shared/admin-core.ts，
 * scripts/build-fn-assets.mjs 派生，勿手改）；本文件只做 HTTP 收发与端口接线。
 * 只有 POST JSON 接口（动作在 body.action）；页面与同源转发在 admin-web/（EdgeOne Makers，ADMIN_ORIGIN），不开放跨域。
 * 另有一个内部动作：maintenance 带签名唤起时发送异常收款提醒邮件，不返回任何业务数据。
 * 部署与绑定步骤见 docs/ADMIN_CONSOLE.md。
 */
const http = require('http')
const { createAdminHandler, createGatewayAuth, readAdminConfig, sendAlerts, verifyCbToken } = require('./admin-core.js')
const { INTERNAL_HEADER, signInternal, verifyInternal } = require('./internal-call.js')
const { SmtpSession, buildMime, withTimeout } = require('./smtp.js')

const ENV_ID = process.env.CLOUDBASE_ENV_ID || ''
const API_KEY = process.env.CLOUDBASE_APIKEY || ''
const PAY_REFUND_URL = 'https://ulink.ren/pay/internal/refund'
const BODY_LIMIT = 8192
const HEADERS = {
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Robots-Tag': 'noindex, nofollow',
  'Cache-Control': 'no-store',
}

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

async function sendNotice(to, subject, text, limitMs = 8000) {
  const from = process.env.SMTP_USER || ''
  const pass = process.env.SMTP_PASS || ''
  if (!from || !pass) throw new Error('smtp_not_configured')
  const session = new SmtpSession({ host: 'smtp.exmail.qq.com', port: 465, user: from, pass })
  try {
    await withTimeout((async () => {
      await session.connect()
      await session.sendMail(from, to, buildMime(subject, text, from, to, '', 'ulink.ren'))
      await session.quit()
    })(), limitMs, 'SMTP')
  } finally {
    session.close()
  }
}

/** 请 pay 退款：渠道密钥只在 pay，这里只传已确认的退款单号。
 * 渠道最慢约 13 秒（支付宝申请 8 秒 + 查询 5 秒），等 18 秒，再发邮件 5 秒，要赶在本函数 30 秒上限前回复 */
async function refund(refundNo) {
  const res = await fetch(PAY_REFUND_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', [INTERNAL_HEADER]: signInternal(API_KEY, `refund:${refundNo}`) },
    body: JSON.stringify({ refundNo }),
    signal: AbortSignal.timeout(18000),
  })
  const out = await res.json().catch(() => null)
  if (!res.ok || typeof out?.ok !== 'boolean') throw new Error(`pay refund: HTTP ${res.status}`)
  return out
}

function createLiveHandler() {
  const config = readAdminConfig(process.env)
  if (!config || !ENV_ID || !API_KEY) return null
  const verifyToken = async (bearer) => {
    const r = await verifyCbToken(bearer, { envId: ENV_ID })
    return r.ok ? r.uid : null
  }
  const notify = (subject, text, limitMs) => sendNotice(config.email, subject, text, limitMs)
  return {
    handler: createAdminHandler(config, { rpc, notify, refund, ...createGatewayAuth({ envId: ENV_ID, verifyToken }) }),
    billingAlerts: () => sendAlerts({ rpc, notify }, config.origin),
  }
}

/** handler 为空表示未配置：一律 503 */
function createServer(handler, billingAlerts) {
  return http.createServer(async (req, res) => {
    const json = (status, obj, extra = {}) => {
      const body = JSON.stringify(obj)
      res.writeHead(status, {
        ...HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        ...extra,
      })
      res.end(body)
    }
    try {
      if (!handler) return json(503, { error: '后台尚未配置' })
      if (req.method !== 'POST') return json(405, { error: '不支持的请求' }, { Allow: 'POST' })
      const signature = req.headers[INTERNAL_HEADER]
      if (signature !== undefined) {
        if (!billingAlerts || !verifyInternal(API_KEY, 'billing-alerts', signature)) return json(403, { error: '没有权限' })
        return json(200, { ok: true, sent: await billingAlerts() })
      }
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
  const live = createLiveHandler()
  if (!live) console.error('[admin-console] 配置缺失或不合格，所有请求返回 503')
  createServer(live && live.handler, live && live.billingAlerts).listen(Number(process.env.PORT) || 9000, () => console.log('[admin-console] listening'))
}
