/**
 * send-feedback — 应用内反馈表单 → 企业邮箱（CloudBase HTTP 云函数）
 *
 * 从 supabase/functions/send-feedback/index.ts 迁移而来。业务逻辑**原样搬**：
 * honeypot 静默吞、PoW 无感人机、IP 哈希 DB 计数限流（1h/5）、落库优先
 * （SMTP 失败不影响内容归档）、零依赖 SMTP 六步会话（见 smtp.js）。
 *
 * 迁移差异（刻意为之）：
 * 1) 运行时：Deno.connectTls → Node tls.connect（smtp.js）；crypto.subtle → crypto.createHash。
 * 2) 落库：Supabase service_role → CloudBase rdb（CLOUDBASE_APIKEY，绕过 RLS）。
 *    a) rdb insert 不返回插入行（data: {}），而本流程要拿 id 回写 mail 状态
 *       → id 显式生成（crypto.randomUUID()）。
 *    b) rdb .insert() 不是原生 Promise（无 .catch），返回 {error,...} 必须主动检查。
 * 3) 限流与 report-error 同款 DB 计数形状（select head+count + eq + gte），查询失败
 *    500 fail-closed（与原版 rate_check_failed 一致）。
 *
 * 登录用户带令牌提交时，另在 private.feedback_threads 记下账号，供后台站内回信（20270102000002）。
 * 令牌无效或登记失败都不影响反馈本身，按未登录处理。
 * 凭据：HTTP 云函数必须显式凭证（CLOUDBASE_APIKEY，绝不进代码/响应）。
 */

// 客户端 IP 弱信号（真源 cloudbase/_shared/weak-ip.ts，派生件勿手改；可伪造，只作产品限额与日志）
const { weakClientIp } = require('./weak-ip.js')
const http = require('http')
const crypto = require('crypto')
const { SmtpSession, buildMime, withTimeout } = require('./smtp.js')
const { buildImageMime } = require('./image-mail.js')
const { issuePowChallenge, verifyPowSolution } = require('./pow.js')
const { verifyCbToken } = require('./cb-auth.js')

const ENV_ID = process.env.CLOUDBASE_ENV_ID || ''
const API_KEY = process.env.CLOUDBASE_APIKEY || ''
const SMTP_HOST = process.env.SMTP_HOST || 'smtp.exmail.qq.com'
const SMTP_PORT = Number(process.env.SMTP_PORT || 465)
const SMTP_USER = process.env.SMTP_USER || ''
const SMTP_PASS = process.env.SMTP_PASS || ''
const FEEDBACK_TO = process.env.FEEDBACK_TO || 'support@ulink.ren'
/** 发件人：多数 SMTP 要求与登录账号一致，故默认取 SMTP_USER */
const FEEDBACK_FROM = process.env.FEEDBACK_FROM || SMTP_USER
/**
 * 人机验证开关（CloudBase auth captcha，按需挑战）：
 * '1'/'true' → 未带有效 captcha_token 的提交回 400 {error:'captcha_required'}，
 * 前端拉起图形验证码后带 token 重交；token 一次性消费（防重放）。
 * 未配置 → 跳过（仅 honeypot + 限流）。
 */
const REQUIRE_CAPTCHA = /^(1|true)$/i.test(process.env.REQUIRE_CAPTCHA || '')
/**
 * PoW 无感验证开关（默认开）：提交须携带 pow 解答（客户端后台静默解题）。
 * 有效 PoW 直接放行（跳过图形验证码）；缺失/无效/重放 → 回落 captcha_required
 * （图形验证码兜底）。REQUIRE_CAPTCHA 同关时，无有效 PoW 回 pow_required 并附新挑战。
 */
const REQUIRE_POW = !/^(0|false)$/i.test(process.env.REQUIRE_POW || '')
/** PoW 挑战 HMAC 签名密钥（防客户端伪造/降难度）；未配置视为未启用（fail-closed 到 captcha） */
const POW_SECRET = process.env.POW_SECRET || ''
/** IP 哈希盐：独立于 report-error / check-link，防跨接口关联 */
const IP_HASH_SALT = process.env.IP_HASH_SALT || 'ulink-feedback'
const APP_ORIGIN = (process.env.APP_ORIGIN || 'https://ulink.ren').replace(/\/+$/, '')

const MAX_MESSAGE = 4000
const MAX_CONTACT = 200
const MIN_MESSAGE = 5
const RATE_LIMIT = 5
const RATE_WINDOW_MS = 60 * 60 * 1000
// 与 IP 无关的全局小时上限：X-Forwarded-For / X-Real-IP 可伪造，按 ip_hash 的 5 次/小时
// 换一次请求头就是新桶；每条反馈都会发一封邮件，全局桶保证邮件总量有上限（与 check-link /
// read-page / ai-api 同口径）。正常反馈量远低于此值。
const gfVal = parseInt(process.env.FEEDBACK_GLOBAL_PER_HOUR || '60', 10)
const RATE_GLOBAL_PER_HOUR = Number.isFinite(gfVal) && gfVal > 0 ? gfVal : 60
const SMTP_TIMEOUT_MS = 20_000

/** 允许的来源：环境变量优先；未注入时回落到主站/默认域/本地 dev（不开放 *） */
const DEFAULT_ALLOWED_ORIGINS = [
  'https://ulink.ren',
  'https://ulink.pages.dev',
  'https://ulink-d1g5srvjo54b1886a-1436146693.tcloudbaseapp.com',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
]
const ENV_ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean)
const ALLOWED_ORIGINS = ENV_ALLOWED_ORIGINS.length ? ENV_ALLOWED_ORIGINS : DEFAULT_ALLOWED_ORIGINS

function isOriginAllowed(origin) {
  return !!origin && ALLOWED_ORIGINS.includes(origin)
}

function corsHeaders(origin) {
  const h = {
    Vary: 'Origin',
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
  }
  if (isOriginAllowed(origin)) h['Access-Control-Allow-Origin'] = origin
  return h
}

function sendJson(res, status, body) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    ...(res._cors || {}),
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

/** 登录用户可附截图；前端已压到单张 300KB 以内，base64 约多三分之一 */
const MAX_IMAGES = 3
const MAX_IMAGE_BYTES = 300 * 1024

/** 按文件头认格式，不信前端报的类型；不是图片或过大返回 null */
function parseImage(b64) {
  if (typeof b64 !== 'string' || b64.length > MAX_IMAGE_BYTES * 1.4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) return null
  const buf = Buffer.from(b64, 'base64')
  if (buf.length < 12 || buf.length > MAX_IMAGE_BYTES) return null
  const mime = buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP' ? 'image/webp'
    : buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff ? 'image/jpeg'
      : buf.toString('latin1', 0, 8) === '\x89PNG\r\n\x1a\n' ? 'image/png' : null
  return mime && { mime, data: buf.toString('base64') }
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      chunks.push(buf)
      size += buf.length
      if (size > limit) {
        reject(new Error('body_too_large'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!chunks.length) return resolve({})
      const raw = Buffer.concat(chunks).toString('utf8')
      if (!raw) return resolve({})
      try {
        resolve(JSON.parse(raw))
      } catch (e) {
        reject(new Error('invalid_json'))
      }
    })
    req.on('error', reject)
  })
}

function sha256Hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex')
}

function looksLikeEmail(s) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) && s.length <= 200
}

function buildBody(f) {
  return [
    '与链 · ulink 用户反馈',
    '',
    '时间：' + f.at,
    '联系方式：' + (f.contact || '（未填写）'),
    '站内回信：' + (f.canReply ? '可以，在管理后台「反馈」里写' : '不可以（提交时未登录）'),
    ...(f.images ? ['截图：' + f.images + ' 张，见下方（后台「反馈」里也能看，保留 90 天）'] : []),
    '语言：' + (f.locale || '未知'),
    '版本：' + (f.appVersion || '未知'),
    'IP 哈希：' + f.ipHash,
    '浏览器：' + (f.ua || '未知'),
    '记录 ID：' + f.id,
    '站点：' + APP_ORIGIN,
    '',
    '------ 反馈内容 ------',
    f.message,
    '',
  ].join('\r\n')
}

let _db = null
function getDb() {
  if (_db) return _db
  const cloudbase = require('@cloudbase/node-sdk')
  const app = cloudbase.init({ env: ENV_ID, accessKey: API_KEY })
  _db = app.rdb()
  return _db
}

const handleRequest = async (req, res) => {
  const origin = req.headers.origin || ''
  res._cors = corsHeaders(origin)

  if (req.method === 'OPTIONS') {
    // 白名单外的预检直接拒（不再回 ACAO: *）
    res.writeHead(isOriginAllowed(origin) ? 204 : 403, res._cors)
    res.end()
    return
  }
  // 带 Origin 的浏览器请求必须在白名单内；无 Origin 的服务端直调仍需 PoW
  if (origin && !isOriginAllowed(origin)) {
    sendJson(res, 403, { error: 'origin_not_allowed' })
    return
  }
  // GET = 签发 PoW 挑战（前端开弹窗时预取、后台静默解题，用户零感知）
  if (req.method === 'GET') {
    if (!POW_SECRET) {
      sendJson(res, 503, { error: 'pow_unavailable' })
      return
    }
    sendJson(res, 200, { ok: true, pow: issuePowChallenge(POW_SECRET) })
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method_not_allowed' })
    return
  }
  if (!ENV_ID || !API_KEY) {
    console.error('[send-feedback] missing env CLOUDBASE_ENV_ID / CLOUDBASE_APIKEY')
    sendJson(res, 500, { error: 'not_configured' })
    return
  }

  let payload
  try {
    payload = await readJsonBody(req, req.headers.authorization ? 1_400_000 : 100_000)
  } catch (e) {
    sendJson(res, 400, { error: e.message || 'invalid_json' })
    return
  }

  const message = String(payload.message ?? '').trim()
  const contact = String(payload.contact ?? '').trim()
  const locale = String(payload.locale ?? '').slice(0, 20)
  const appVersion = String(payload.appVersion ?? '').slice(0, 40)
  // honeypot：正常用户看不到这个字段，填了即为机器人
  const honeypot = String(payload.website ?? '').trim()

  if (honeypot) {
    sendJson(res, 200, { ok: true, skipped: true })
    return
  }
  if (message.length < MIN_MESSAGE) {
    sendJson(res, 400, { error: 'message_too_short' })
    return
  }
  if (message.length > MAX_MESSAGE) {
    sendJson(res, 400, { error: 'message_too_long' })
    return
  }
  if (contact.length > MAX_CONTACT) {
    sendJson(res, 400, { error: 'contact_too_long' })
    return
  }

  const ip = weakClientIp(req)
  const ipHash = sha256Hex(ip + '|' + IP_HASH_SALT)

  const db = getDb()

  // ── 人机验证：PoW 是唯一主闸，缺密钥必须 fail-closed ──
  // 旧实现的 captcha_token 分支只做一次性计数、从不验真，任意字符串即可绕过；
  // 且 POW_SECRET 缺省时整个 PoW 主闸被跳过。前端 lib/pow.ts 会自动预解，
  // 因此强制 PoW 不影响正常用户，未通过一律回 pow_required 附新挑战。
  if (!POW_SECRET) {
    sendJson(res, 503, { error: 'feedback_unavailable' })
    return
  }
  let powSatisfied = false
  const powSol = payload.pow
  if (powSol && verifyPowSolution(POW_SECRET, powSol)) {
    const claim = await db.rpc('consume_rate_limit', {
      p_key: 'fb-pow:' + String(powSol.jti),
      p_limit: 1,
      p_window_secs: 600,
    })
    // fail-closed：只认显式 true（consume_rate_limit 拒绝时 data 是 {}）
    if (!claim.error && claim.data === true) powSatisfied = true
  }
  if (!powSatisfied) {
    sendJson(res, 400, { error: 'pow_required', pow: issuePowChallenge(POW_SECRET) })
    return
  }

  // 限流：同 IP 1 小时内提交数（DB 计数跨实例一致；查询失败 fail-closed）
  try {
    const since = new Date(Date.now() - RATE_WINDOW_MS).toISOString()
    const r = await db
      .from('feedback_messages')
      .select('*', { count: 'exact', head: true })
      .eq('ip_hash', ipHash)
      .gte('created_at', since)
    if (r.error) {
      console.error('[send-feedback] rate check failed:', r.error)
      sendJson(res, 500, { error: 'rate_check_failed' })
      return
    }
    if ((r.count ?? 0) >= RATE_LIMIT) {
      sendJson(res, 429, { error: 'rate_limited' })
      return
    }
    // 全局桶放在单 IP 检查之后：被单 IP 拒绝的请求不消耗全局额度
    const g = await db.rpc('consume_rate_limit', {
      p_key: 'fb-global',
      p_limit: RATE_GLOBAL_PER_HOUR,
      p_window_secs: 3600,
    })
    if (g.error) {
      console.error('[send-feedback] global rate limit failed (fail-closed):', g.error)
      sendJson(res, 500, { error: 'rate_check_failed' })
      return
    }
    // 已知坑：拒绝时 data 是 {} 而非 false，只认显式 true
    if (g.data !== true) {
      sendJson(res, 429, { error: 'rate_limited' })
      return
    }
  } catch (e) {
    console.error('[send-feedback] rate check threw:', e)
    sendJson(res, 500, { error: 'rate_check_failed' })
    return
  }

  // id 显式生成：rdb insert 不返回插入行，而后面要按 id 回写 mail 状态
  const rowId = crypto.randomUUID()
  const ins = await db.from('feedback_messages').insert({
    id: rowId,
    message,
    contact: contact || null,
    ip_hash: ipHash,
    user_agent: String(req.headers['user-agent'] || '').slice(0, 400) || null,
    locale: locale || null,
    app_version: appVersion || null,
    mail_sent: false,
    mail_error: null,
  })
  if (ins.error) {
    console.error('[send-feedback] insert failed:', ins.error)
    sendJson(res, 500, { error: 'store_failed' })
    return
  }

  // 登记是哪个账号提的：只认验过签的令牌，不信请求体
  let canReply = false
  if (req.headers.authorization) {
    try {
      const auth = await verifyCbToken(req.headers.authorization, { envId: ENV_ID })
      if (auth.ok) {
        const link = await db.rpc('link_feedback', { p_id: rowId, p_uid: auth.uid })
        if (link.error) console.error('[send-feedback] link failed:', link.error)
        canReply = !link.error && link.data === true
      }
    } catch (e) {
      console.error('[send-feedback] link threw:', e && e.message)
    }
  }

  // 截图只收已登记账号的；存不进去不影响文字，把存下的张数告诉前端
  const images = []
  if (canReply && Array.isArray(payload.images)) {
    for (const [i, raw] of payload.images.slice(0, MAX_IMAGES).entries()) {
      const img = parseImage(raw)
      if (!img) continue
      try {
        const r = await db.rpc('add_feedback_image', { p_id: rowId, p_n: i + 1, p_mime: img.mime, p_data: img.data })
        if (r.error) console.error('[send-feedback] image failed:', r.error)
        else if (r.data === true) images.push(img)
      } catch (e) {
        console.error('[send-feedback] image threw:', e && e.message)
      }
    }
  }

  // 发信：失败不影响已落库的反馈内容
  let mailSent = false
  let mailError = null
  if (SMTP_USER && SMTP_PASS && FEEDBACK_TO) {
    const session = new SmtpSession({ host: SMTP_HOST, port: SMTP_PORT, user: SMTP_USER, pass: SMTP_PASS })
    try {
      const at = new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
      const body = buildBody({
        id: rowId,
        at,
        contact,
        canReply,
        images: images.length,
        locale,
        appVersion,
        ipHash,
        ua: req.headers['user-agent'] || '',
        message,
      })
      const subject = '与链 ulink · 用户反馈' + (contact ? '（' + contact + '）' : '')
      const replyTo = looksLikeEmail(contact) ? contact : ''
      const mime = images.length
        ? buildImageMime({ subject, body, from: FEEDBACK_FROM, to: FEEDBACK_TO, replyTo, domain: 'ulink.ren', images })
        : buildMime(subject, body, FEEDBACK_FROM, FEEDBACK_TO, replyTo, 'ulink.ren')
      await withTimeout(
        (async () => {
          await session.connect()
          await session.sendMail(FEEDBACK_FROM, FEEDBACK_TO, mime)
          await session.quit()
        })(),
        SMTP_TIMEOUT_MS,
        'SMTP',
      )
      mailSent = true
    } catch (e) {
      mailError = String((e && e.message) || e).slice(0, 500)
    } finally {
      session.close()
    }
  } else {
    mailError = 'smtp_not_configured'
  }

  const upd = await db
    .from('feedback_messages')
    .update({ mail_sent: mailSent, mail_error: mailError })
    .eq('id', rowId)
  if (upd.error) console.error('[send-feedback] update mail status failed:', upd.error)

  sendJson(res, 200, { ok: true, mailSent, canReply, images: images.length })
}

// 外层兜底（2026-12-08 入口层审计）：PoW 认领 / 落库 / 回写等 RPC 在网络层抛异常时，
// async 处理器的 rejection 无人接住——Node 15+ 默认直接让进程退出。统一收口成 500。
const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((e) => {
    console.error('[send-feedback] unhandled:', e)
    if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' })
    else res.destroy()
  })
})

const PORT = Number(process.env.PORT) || 9000
server.listen(PORT, () => {
  console.log('[send-feedback] listening on :' + PORT)
})
