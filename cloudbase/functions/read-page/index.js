/**
 * read-page — 网页正文读取（CloudBase HTTP 云函数）
 *
 * 原名 jina-proxy，转发 r.jina.ai；上海机房连不上它，
 * 改为由本函数直接抓取目标网页（page-fetch.js，含 SSRF 防护）并提取文字（page-text.js）。
 *
 * 鉴权：必须带 `Authorization: Bearer <CloudBase access_token>`，匿名开放等于免费抓取代理。
 * 限流：按 uid 60/min + 与身份无关的全局 600/min（防批量注册账号绕过）。
 * 断连：res 'close' 事件（未正常结束即 abort 上游）。
 */

const http = require('http')
const { isOriginAllowed, buildCorsHeaders, validateUrlShape } = require('./ssrf-guard.js')
const { fetchPage, PageError } = require('./page-fetch.js')
const { pageToText } = require('./page-text.js')
// 全局日预算（真源 cloudbase/_shared/daily-budget.ts，派生件勿手改）
const { readDailyBudget, consumeDailyBudget, BUDGET_EXHAUSTED_BODY } = require('./daily-budget.js')
/** 全局日预算（转发次数）：触顶当天 503，0 = 关闭 */
const DAILY_BUDGET = readDailyBudget(process.env.READ_PAGE_DAILY_BUDGET, 3000)
const { verifyCbToken } = require('./cb-auth.js')

const ENV_ID = process.env.CLOUDBASE_ENV_ID || ''
const API_KEY = process.env.CLOUDBASE_APIKEY || ''
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean)
/** 每用户限流（次/分钟） */
const rlVal = parseInt(process.env.READ_PAGE_RATE_LIMIT_PER_MIN || '60', 10)
const RATE_LIMIT_PER_MIN = Number.isFinite(rlVal) && rlVal > 0 ? rlVal : 60
/** 与用户身份无关的全局兜底（次/分钟）：防批量注册账号把转发层当免费代理 */
const glVal = parseInt(process.env.READ_PAGE_RATE_LIMIT_GLOBAL_PER_MIN || '600', 10)
const GLOBAL_RATE_LIMIT_PER_MIN = Number.isFinite(glVal) && glVal > 0 ? glVal : 600
const toVal = parseInt(process.env.READ_PAGE_TIMEOUT_MS || '12000', 10)
const UPSTREAM_TIMEOUT_MS = Number.isFinite(toVal) && toVal > 0 ? toVal : 12000

function sendJson(res, status, body, extraHeaders) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    ...extraHeaders,
  })
  res.end(payload)
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (c) => {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
      chunks.push(buf)
      size += buf.length
      if (size > 100_000) {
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

let _db = null
function getDb() {
  if (_db) return _db
  const cloudbase = require('@cloudbase/node-sdk')
  const app = cloudbase.init({ env: ENV_ID, accessKey: API_KEY })
  _db = app.rdb()
  return _db
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers['origin'] || null
  const cors = buildCorsHeaders(origin, ALLOWED_ORIGINS)

  if (req.method === 'OPTIONS') {
    res.writeHead(isOriginAllowed(origin, ALLOWED_ORIGINS) ? 200 : 403, cors)
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'Method not allowed' }, { ...cors, Allow: 'POST, OPTIONS' })
    return
  }
  if (!ENV_ID || !API_KEY) {
    sendJson(res, 500, { error: 'not_configured' }, cors)
    return
  }
  // 带 Origin 的浏览器请求必须在白名单内（未配置白名单 = fail-closed）。
  // 无 Origin 的服务端调用仍要求下方 Bearer 鉴权，不构成匿名入口。
  if (origin && !isOriginAllowed(origin, ALLOWED_ORIGINS)) {
    sendJson(res, 403, { error: 'Origin not allowed' }, cors)
    return
  }

  // 鉴权：fail-closed。转发层会代用户外呼第三方，匿名放开即免费开放代理。
  let uid = ''
  try {
    const auth = await verifyCbToken(req.headers.authorization, { envId: ENV_ID })
    if (!auth.ok) {
      sendJson(res, 401, { error: 'unauthorized' }, cors)
      return
    }
    uid = auth.uid
  } catch (e) {
    console.error('[read-page] auth failed (fail-closed):', e)
    sendJson(res, 503, { error: 'Service temporarily unavailable' }, cors)
    return
  }

  // 客户端断连 → 取消上游抓取
  const upstreamAbort = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) upstreamAbort.abort()
  })

  try {
    // 限流 fail-closed（与 extract-video 同口径）：
    //  1) 按 uid 60/min —— 单用户配额；
    //  2) 全局 600/min —— 与身份无关，防批量注册账号绕过。
    const db = getDb()
    const buckets = [
      { key: 'read-page:uid:' + uid, limit: RATE_LIMIT_PER_MIN },
      { key: 'read-page:global', limit: GLOBAL_RATE_LIMIT_PER_MIN },
    ]
    for (const b of buckets) {
      const rl = await db.rpc('consume_rate_limit', {
        p_key: b.key,
        p_limit: b.limit,
        p_window_secs: 60,
      })
      if (rl.error) {
        console.error('[read-page] rate limit rpc failed (fail-closed):', rl.error)
        sendJson(res, 503, { error: 'Service temporarily unavailable' }, cors)
        return
      }
      // 已知坑：拒绝时 data 可能是 {} 而非 false
      if (rl.data !== true) {
        sendJson(res, 429, { error: 'Rate limit exceeded' }, { ...cors, 'Retry-After': '60' })
        return
      }
    }

    // 封禁中 / 已注销的账号：登录令牌过期前仍能通过鉴权，在这里拦下
    const ban = await db.rpc('fn_assert_not_banned', { p_uid: uid })
    if (ban.error) {
      if (String(ban.error.message || ban.error).includes('account_banned')) {
        sendJson(res, 403, { error: 'account_banned' }, cors)
        return
      }
      console.error('[read-page] ban check failed (fail-closed):', ban.error)
      sendJson(res, 503, { error: 'Service temporarily unavailable' }, cors)
      return
    }

    let body
    try {
      body = await readJsonBody(req)
    } catch (e) {
      sendJson(res, 400, { error: 'Invalid JSON body' }, cors)
      return
    }
    const rawUrl = typeof body?.url === 'string' ? body.url.trim() : ''

    let parsed
    try {
      parsed = validateUrlShape(rawUrl)
    } catch (e) {
      sendJson(res, 400, { error: (e && e.message) || 'Invalid URL' }, cors)
      return
    }

    // 通过输入检查后才消耗读取预算；分钟限流仍覆盖无效请求。
    if (upstreamAbort.signal.aborted) return
    const budget = await consumeDailyBudget(db, 'read-page', DAILY_BUDGET)
    if (budget !== 'ok') {
      sendJson(res, 503, budget === 'exhausted' ? BUDGET_EXHAUSTED_BODY : { error: 'Service temporarily unavailable' }, cors)
      return
    }

    try {
      const page = await fetchPage(parsed.href, {
        signal: AbortSignal.any([upstreamAbort.signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
      })
      const text = pageToText(page, body.maxChars)
      if (!text) throw new PageError('页面里没有可读取的文字')
      sendJson(res, 200, { url: parsed.href, text }, cors)
    } catch (e) {
      // 不记网址：用户读的是什么页面不进日志
      console.error('[read-page] read failed:', (e && e.name) || 'Error', (e && (e.code || e.status)) || '')
      sendJson(res, 502, { error: e instanceof PageError ? e.message : '页面读取超时或网络异常' }, cors)
    }
  } catch (error) {
    console.error('[read-page] internal error:', error)
    sendJson(res, 500, { error: 'Internal server error' }, cors)
  }
})

const PORT = Number(process.env.PORT) || 9000
server.listen(PORT, () => {
  console.log('[read-page] listening on :' + PORT)
})
