/**
 * ai-api — AI 候选 / 网页元数据提取（CloudBase HTTP 云函数）
 *
 * 背景（2026-11-09）：Cloudflare Pages 部署已迁国内 CloudBase，`ulink.pages.dev`
 * 不再是本站端点，原先托在 CF Functions 的 `/api/ai-candidates`、
 * `/api/extract-metadata` 随之失效。本函数用 Node 适配层直接复用两份既有实现
 * （`functions/api/*.ts` 由 esbuild 派生到本目录），业务逻辑零重写：
 *   - Origin 白名单 / Bearer 鉴权 / 软限流仍由共享的 cf-guard 负责；
 *   - 本层只做 Node http ⇄ Web Request/Response 的转译 + action 分流。
 *
 * 路由：`/ai-api?action=candidates` / `/ai-api?action=extract`
 * 凭据：LLM_API_KEY 由部署脚本注入；缺失时 handler 自身 503（不部署假 key）。
 */

const http = require('http')
const { verifyCbToken } = require('./cb-auth.js')
// 身份分层 + 分池全局桶（真源 cloudbase/_shared/tier-gate.ts，派生件勿手改）
const { resolveIdentity, consumeBuckets, globalKey, rpcConsume } = require('./tier-gate.js')
// 全局日预算（真源 cloudbase/_shared/daily-budget.ts，派生件勿手改）
const { readDailyBudget, consumeDailyBudget, shanghaiDay, BUDGET_EXHAUSTED_BODY } = require('./daily-budget.js')
// 封禁 / 已注销账号拦截（真源 cloudbase/_shared/ban-check.ts，派生件勿手改）
const { checkNotBanned } = require('./ban-check.js')
/** 全局日预算（两个 action 合计）：触顶当天 503，0 = 关闭 */
const DAILY_BUDGET = readDailyBudget(process.env.AIAPI_DAILY_BUDGET, 5000)

// 2026-11-14 审计 #8：ai-api 直耗 LLM_API_KEY，原先没有任何全局配额，
// 且 cf-guard 的限流键取的是客户端可伪造的 CF-Connecting-IP（换头即绕过）。
// 这里加一层 DB 计数的全局硬闸，fail-closed（与 check-link 同口径）。
const ENV_ID = process.env.CLOUDBASE_ENV_ID || ''
const API_KEY = process.env.CLOUDBASE_APIKEY || ''
let _db = null
function getDb() {
  if (_db) return _db
  const cloudbase = require('@cloudbase/node-sdk')
  _db = cloudbase.init({ env: ENV_ID || cloudbase.SYMBOL_CURRENT_ENV, accessKey: API_KEY }).rdb()
  return _db
}

/** 每身份 60s 窗口内的调用上限；DB 计数跨实例共享。匿名个人桶是共享键（无可信身份可分） */
const AIAPI_LIMIT_AUTHED = 30
/** 每账号每天的调用上限（两个 action 合计）：免得一个账号就把全站当天的预算耗光。0 = 关闭 */
const AIAPI_USER_DAILY = readDailyBudget(process.env.AIAPI_USER_DAILY, 1000)
// 2026-11-30 P-2：全局桶按身份分池且挪到验签之后。原先固定桶在 requireAuth 之前扣减，
// 匿名/伪造令牌刷满后登录用户也一起 429；且个人桶由**未验签**的 Bearer 派生，
// 随机 token 会无限新建计数行。现在：离线验签通过才进登录池、按 uid 计；
// 验不过的 Bearer 先进独立「未验证池」再走在线兜底。
const AIAPI_LIMIT_GLOBAL = parseInt(process.env.AIAPI_GLOBAL_PER_MIN || '600', 10)
const AIAPI_LIMIT_UNVERIFIED = parseInt(process.env.AIAPI_UNVERIFIED_PER_MIN || '120', 10)

/**
 * 准入：解析身份 + 扣分池全局桶与个人桶 + 拦封禁账号。返回 { ok, uid } 或 { ok:false, status, error }。
 * 2026-12-01 决策（D-3）：ai-api 只对登录用户开放——匿名 401 login_required，无效令牌 401 invalid_token
 * （包括不调模型的 extract noAi：它同样是代用户外呼的抓取器）。
 */
async function admit(req, action) {
  const consume = rpcConsume(getDb())
  const idr = await resolveIdentity(req.headers.authorization, {
    fn: 'ai-api',
    verify: (h, o) => verifyCbToken(h, { envId: ENV_ID, ...o }),
    consume,
    unverifiedPerMin: AIAPI_LIMIT_UNVERIFIED,
  })
  if (!idr.ok) {
    if (idr.status === 503) console.error('[ai-api] identity/rate rpc failed (fail-closed)')
    return idr
  }
  if (idr.identity.kind === 'invalid') return { ok: false, status: 401, error: 'invalid_token' }
  if (idr.identity.kind !== 'authed') return { ok: false, status: 401, error: 'login_required' }
  const uid = idr.identity.uid
  const tier = 'authed'
  const gate = await consumeBuckets(consume, [
    { key: globalKey('ai-api', tier, action), limit: AIAPI_LIMIT_GLOBAL },
    { key: `ai-api:${action}:uid:${uid}`, limit: AIAPI_LIMIT_AUTHED },
  ])
  if (!gate.ok) {
    if (gate.status === 503) console.error('[ai-api] rate limit rpc failed (fail-closed)')
    return gate
  }
  // 不调模型的 extract noAi 不经过 checkAiAccess，封禁必须在这里查
  const ban = await checkNotBanned(getDb(), uid)
  if (!ban.ok) return ban
  return { ok: true, uid }
}

/** 请求本身合法之后才扣：先扣个人当日次数，再扣全局日预算（与身份无关的最后一道闸） */
async function spendDaily(uid) {
  const own = await consumeBuckets(rpcConsume(getDb()), [
    { key: `ai-api:daily:uid:${uid}:${shanghaiDay()}`, limit: AIAPI_USER_DAILY, windowSecs: 90000 },
  ])
  if (!own.ok) return own
  const budget = await consumeDailyBudget(getDb(), 'ai-api', DAILY_BUDGET)
  if (budget !== 'ok') return { ok: false, status: 503, error: budget === 'exhausted' ? 'budget_exhausted' : 'quota_unavailable' }
  return { ok: true }
}

// AI 访问权判断与退还：见 ./ai-access.js（独立成模块以便单测）
const { checkAiAccess, refundAiAccess, extractSkipsAi, requestProblem } = require('./ai-access.js')

// 派生产物（esbuild 从 functions/api/*.ts 生成，请勿手改）
const candidates = require('./ai-candidates.js')
const extract = require('./extract-metadata.js')

const PORT = 9000
/** 请求体上限：两个端点都是小 JSON（分类/标签最多各 60 条），1MB 足够且防撑爆 */
const MAX_BODY_BYTES = 1024 * 1024

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        reject(new Error('body_too_large'))
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

function buildHeaders(nodeHeaders) {
  const headers = new Headers()
  // 客户端可伪造的 IP 头一律剥离：CloudBase 网关不回填可信 IP，原先 buildHeaders
  // 原样复制 cf-connecting-ip / x-forwarded-for，使 cf-guard 的软限流键能被逐请求
  // 换掉而完全绕过。剥掉后键退化为「白名单 Origin + path」（非白名单 Origin 会被
  // guard 直接 403），配合上面的 DB 全局硬闸使用。
  const SPOOFABLE_IP_HEADERS = new Set([
    'cf-connecting-ip', 'x-forwarded-for', 'x-real-ip',
    'x-client-ip', 'true-client-ip', 'forwarded',
  ])
  for (const [key, value] of Object.entries(nodeHeaders || {})) {
    if (SPOOFABLE_IP_HEADERS.has(key.toLowerCase())) continue
    if (typeof value === 'string') headers.set(key, value)
    else if (Array.isArray(value)) headers.set(key, value.join(','))
  }
  return headers
}

function toWebRequest(req, bodyBuffer) {
  const host = req.headers['x-forwarded-host'] || req.headers.host || 'ulink.ren'
  const url = `https://${host}${req.url || '/'}`
  const method = (req.method || 'GET').toUpperCase()
  const hasBody = method !== 'GET' && method !== 'HEAD'
  return new Request(url, {
    method,
    headers: buildHeaders(req.headers),
    body: hasBody ? bodyBuffer : undefined,
  })
}

async function writeWebResponse(webRes, res) {
  res.statusCode = webRes.status
  webRes.headers.forEach((value, key) => res.setHeader(key, value))
  const buffer = Buffer.from(await webRes.arrayBuffer())
  res.setHeader('content-length', String(buffer.length))
  res.end(buffer)
}

const DEFAULT_CORS_ORIGINS = new Set([
  'https://ulink.ren',
  'http://localhost:5173',
  'http://127.0.0.1:5173',
  'http://localhost:5174',
  'http://127.0.0.1:5174',
])

/** 带 Origin 的请求是否在白名单内（无 Origin 的服务端直调视为通过，仍需下方验签） */
function isWrapperOriginAllowed(req) {
  const origin = req && req.headers ? req.headers.origin : ''
  if (!origin) return true
  let parsed
  try {
    parsed = new URL(origin).origin
  } catch {
    return false
  }
  const envOrigins = (process.env.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim()).filter(Boolean)
  return envOrigins.length ? envOrigins.includes(parsed) : DEFAULT_CORS_ORIGINS.has(parsed)
}

function wrapperCorsHeaders(req) {
  const origin = req && req.headers ? req.headers.origin : ''
  if (!origin || !isWrapperOriginAllowed(req)) return {}
  return {
    'access-control-allow-origin': origin,
    vary: 'Origin',
    'access-control-allow-headers': 'Content-Type, Authorization, X-Ulink-Trace-Id',
  }
}

function sendJson(res, status, payload, req) {
  const body = Buffer.from(JSON.stringify(payload))
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'content-length': String(body.length),
    ...(req ? wrapperCorsHeaders(req) : {}),
  })
  res.end(body)
}

const server = http.createServer(async (req, res) => {
  let db = null
  let uid = null
  let access = null
  try {
    const url = new URL(req.url || '/', 'https://ulink.ren')
    const action = (url.searchParams.get('action') || '').toLowerCase()

    // OPTIONS 预检：两个 handler 共用 cfPreflightResponse（Origin 白名单 + 允许的方法/头）
    if ((req.method || '').toUpperCase() === 'OPTIONS') {
      const webReq = toWebRequest(req)
      const preflight = extract.onRequestOptions({ request: webReq })
      await writeWebResponse(preflight, res)
      return
    }

    // CORS fail-closed（2026-12-08 入口层审计）：白名单外的 Origin 原先要等 handler 内的 cf-guard 才 403，
    // 那时已经读完 1MB 请求体、扣了分池全局桶 / 个人桶 / 全局日预算和 AI 次数（再靠退还补回）。
    // text/plain 简单请求不触发预检，必须在这里先拦。
    if (!isWrapperOriginAllowed(req)) {
      sendJson(res, 403, { success: false, error: 'origin_not_allowed' }, req)
      return
    }

    if (!process.env.LLM_API_KEY) {
      sendJson(res, 503, { success: false, error: 'llm_key_not_configured' }, req)
      return
    }

    if (action !== 'candidates' && action !== 'extract') {
      sendJson(res, 400, { success: false, error: 'invalid_action' }, req)
      return
    }

    // 先读体校验上限，再扣全球限流与个人额度，避免 413 超大请求白扣次数
    const bodyBuffer = req.method === 'POST' ? await readBody(req) : undefined

    // 准入：验签取 uid → 分池全局桶 → 个人桶，先于转发到 LLM（fail-closed）
    // （handler 内的 cf-guard 也会再验一次 token 是否有效）
    const quota = await admit(req, action)
    if (!quota.ok) {
      sendJson(res, quota.status, { success: false, error: quota.error }, req)
      return
    }
    uid = quota.uid
    db = getDb()
    // 方法 / 请求体 / 网址不合法的直接退回，不占当天预算
    const problem = requestProblem(action, req.method, bodyBuffer, url.searchParams.get('url'))
    if (problem) {
      sendJson(res, problem.status, { success: false, error: problem.error }, req)
      return
    }
    const daily = await spendDaily(uid)
    if (!daily.ok) {
      sendJson(res, daily.status, { success: false, error: daily.error }, req)
      return
    }
    // 只读网页（noAi）不查也不扣 AI 次数；aiGate 为 null，前端不会误报「试用用完」
    access = extractSkipsAi(action, bodyBuffer)
      ? { allowed: false, consumed: null, reason: null }
      : await checkAiAccess(db, uid)

    // candidates 是纯 AI 能力：无访问权直接拒绝（402 = 需付费 / 试用用完；401 = 需登录）
    if (action === 'candidates' && !access.allowed) {
      const status = access.reason === 'login_required' ? 401
        : access.reason === 'account_banned' ? 403
        : access.reason === 'quota_unavailable' ? 503
          : access.reason === 'daily_exhausted' || access.reason === 'monthly_exhausted' ? 429 : 402
      sendJson(res, status, { success: false, error: access.reason }, req)
      return
    }

    const webReq = toWebRequest(req, bodyBuffer)
    const context = {
      request: webReq,
      env: { LLM_API_KEY: process.env.LLM_API_KEY, AI_ALLOWED: access.allowed },
    }

    const webRes =
      action === 'candidates'
        ? await candidates.onRequestPost(context)
        : await extract.onRequest(context)

    if (!webRes) {
      if (access.consumed) {
        const c = access.consumed
        access.consumed = null
        await refundAiAccess(db, uid, c, access)
      }
      sendJson(res, 500, { success: false, error: 'internal_error' }, req)
      return
    }

    if (action === 'extract') {
      // 读出 handler 的 JSON：按 ai 字段判断是否真正用到了 AI，并把访问权状态告诉前端
      const text = await webRes.text()
      let data = null
      try { data = JSON.parse(text) } catch { /* 非 JSON 原样透传 */ }
      if (access.consumed && (!data || data.ai !== 'used')) {
        const c = access.consumed
        access.consumed = null
        await refundAiAccess(db, uid, c, access)
      }
      if (data && typeof data === 'object') {
        data.aiGate = access.allowed ? null : access.reason
        const headers = {}
        webRes.headers.forEach((v, k) => { if (k.toLowerCase() !== 'content-length') headers[k] = v })
        res.writeHead(webRes.status, headers)
        res.end(JSON.stringify(data))
        return
      }
      await writeWebResponse(new Response(text, { status: webRes.status, headers: webRes.headers }), res)
      return
    }

    // 失败、或模型没给出任何可用网站（200 + success:false）都退还：用户什么也没拿到
    const text = await webRes.text()
    let ok = false
    try { ok = webRes.status < 400 && JSON.parse(text).success === true } catch { /* 非 JSON 按失败处理 */ }
    if (access.consumed && !ok) {
      const c = access.consumed
      access.consumed = null
      await refundAiAccess(db, uid, c, access)
    }
    await writeWebResponse(new Response(text, { status: webRes.status, headers: webRes.headers }), res)
  } catch (err) {
    if (access && access.consumed && db) {
      await refundAiAccess(db, uid, access.consumed, access).catch(() => {})
    }
    const message = String((err && err.message) || err)
    console.error('[ai-api] error:', message)
    if (!res.headersSent) {
      const status = message === 'body_too_large' ? 413 : 500
      sendJson(res, status, {
        success: false,
        error: status === 413 ? 'body_too_large' : 'internal_error',
      }, req)
    }
  }
})

server.listen(PORT, () => {
  console.log('[ai-api] listening on', PORT)
})
