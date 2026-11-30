/**
 * check-link — 死链检测（evidence API：只回 fetch_outcome + http_status，不回产品 verdict）
 *
 * 从 supabase/functions/check-link/index.ts 迁移而来。**业务逻辑原样搬**：
 * SSRF 三层防御、手动 redirect 链逐跳校验、HEAD→GET 降级、S11 错误信息规范化——
 * 这些是踩过坑换来的，不重写。
 * SSRF 纯逻辑唯一真源是 `cloudbase/_shared/ssrf-guard.ts`（2026-11-29 自 supabase/functions/check-link/ 迁入），
 * 本目录的 `ssrf-guard.js` 由 esbuild 从真源生成（见 scripts/build-fn-assets.mjs），
 * 53 个单测覆盖的是真源，改逻辑只改一处。
 *
 * 迁移差异（刻意为之）：
 * 1) **鉴权**：原实现要求 Supabase JWT 并按 `check-link:<user_id>` 做限流；
 *    CloudBase token 的校验需要额外接口，v1 改为**按 IP 哈希限流**，user_id 落 NULL。
 *    本函数会代用户发起出站请求，是「无上限外呼放大器」的风险点，所以限流是
 *    fail-closed 的（consume_rate_limit RPC 失败直接 503，宁可不可用也不放行）。
 *    频次默认沿用原版量级（默认 1200/min/IP vs 原 1200/min/user），等接上 token 校验再评估收紧。
 * 2) **DNS 解析**：Deno.resolveDns → Node dns.promises.resolve4/resolve6，语义保持
 *    「解析失败 / 0 条记录 / 命中私网 全部拒绝」（H6 fail-closed）。
 *
 * 凭据：HTTP 云函数必须显式凭证（CLOUDBASE_APIKEY，等价 service_role）。
 */

const http = require('http')
const dns = require('dns').promises
const { fetchPinned } = require('./pinned-fetch.js')
const crypto = require('crypto')
const {
  SsrfRejectError,
  isPrivateReject,
  isRedirectDenied,
  isOriginAllowed,
  buildCorsHeaders,
  isTargetDnsSafeSyncResults,
  validateUrlShape,
} = require('./ssrf-guard.js')

// 可选鉴权：仅用于「带 token 的登录用户」执行 linkcheck.daily，匿名调用不要求 token
let verifyCbToken = null
try {
  verifyCbToken = require('./cb-auth.js').verifyCbToken
} catch (e) {
  console.warn('[check-link] cb-auth unavailable, daily per-user quota disabled:', e && e.message)
}

const ENV_ID = process.env.CLOUDBASE_ENV_ID || ''
const API_KEY = process.env.CLOUDBASE_APIKEY || ''

/** 允许的来源：优先取环境变量，缺省仅同源；S9 未配置则 fail-closed 拒绝跨域 */
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean)
const DEFAULT_TIMEOUT_MS = parseInt(process.env.CHECK_LINK_TIMEOUT_MS || '10000', 10)
/** 每 IP 限流（次/分钟）。原版是每用户 1200/min；v1 无用户身份，改为按 IP 限流，默认同为 1200/min/IP */
const RATE_LIMIT_PER_MIN = parseInt(process.env.CHECK_LINK_RATE_LIMIT_PER_MIN || '1200', 10)
// 与客户端 IP 无关的全局固定桶：X-Forwarded-For / X-Real-IP 可伪造，换一次请求头
// 就是一个新的 1200/min 桶和新的匿名日额度桶。这一层保证出站请求总量有上限
// （与 extract-video:1006 同口径），登录用户的 uid 额度不受影响。
const RATE_LIMIT_GLOBAL_PER_MIN = parseInt(process.env.CHECK_LINK_GLOBAL_PER_MIN || '2400', 10)
const MAX_REDIRECTS = 5
/** 匿名手动死链检查日额度：无令牌时按 IP 哈希走独立匿名配额键，避免「直接放行」变成无限外呼 */
const ANON_DAILY_LIMIT = parseInt(process.env.CHECK_LINK_ANON_DAILY_LIMIT || '20', 10)
/** 窗口略大于 1 天；key 带日期 → 自然日固定桶（与 extract-video 匿名额度同口径） */
const ANON_QUOTA_WINDOW_SECS = 90000

/** 上海时区（UTC+8）自然日 key：与 extract-video 的日配额口径一致 */
function shanghaiDateKey() {
  return new Date(Date.now() + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/**
 * 登录用户的每日死链检查额度（plans.features['linkcheck.daily']）。
 * 只统计手动检查（body.mode === 'manual'）；自动巡检按 linkcheck.auto.max 另行限制，
 * 避免一次 500 条巡检把 PRO 的 50 次/日额度瞬间打满。
 * 统一走 consume_daily_feature_quota（内部处理 expired/refunded 回落 free、UTC+8 自然日）。
 * 返回 { ok:true } 放行；否则带 status：429 额度耗尽 / 401 令牌无效 / 503 配额服务不可用。
 * fail-closed：带无效 token 或任何异常都不再 return {ok:true} 静默跳过日配额（对齐 extract-video）。
 */
async function checkDailyQuota(req, db, mode) {
  // cb-auth 缺失时无法验签，保持原放行（部署问题另行告警）
  if (!verifyCbToken) return { ok: true }
  try {
    const auth = await verifyCbToken(req.headers.authorization, { envId: ENV_ID })

    // ── 自动巡检（mode=auto）：PRO 专属，且受独立的每日调用上限保护 ──
    // 旧实现直接 return {ok:true}，任何人传 mode:'auto' 就能绕过手动额度，
    // 同时把按书签数量无界的自动扫描变成免费无限外呼。
    if (mode === 'auto') {
      if (!auth.ok) {
        return auth.reason === 'missing'
          ? { ok: false, status: 401, error: 'login_required' }
          : { ok: false, status: 401, error: 'invalid_token' }
      }
      const ent = await db.rpc('resolve_entitlement', { p_uid: auth.uid })
      if (ent.error) {
        console.error('[check-link] entitlement rpc failed (fail-closed):', ent.error)
        return { ok: false, status: 503, error: 'quota_unavailable' }
      }
      const features = (ent.data && ent.data.features) || {}
      const status = (ent.data && ent.data.status) || 'active'
      if (status === 'expired' || status === 'refunded' || !features['linkcheck.auto']) {
        return { ok: false, status: 403, error: 'auto_not_in_plan' }
      }
      const autoLimit = Number(process.env.LINKCHECK_AUTO_DAILY || 1000)
      const daily = await db.rpc('consume_rate_limit', {
        p_key: 'link-check:auto:' + auth.uid + ':' + shanghaiDateKey(),
        p_limit: Number.isFinite(autoLimit) && autoLimit > 0 ? autoLimit : 1000,
        p_window_secs: ANON_QUOTA_WINDOW_SECS,
      })
      if (daily.error) {
        console.error('[check-link] auto quota rpc failed (fail-closed):', daily.error)
        return { ok: false, status: 503, error: 'quota_unavailable' }
      }
      if (daily.data !== true) {
        return { ok: false, status: 429, error: 'auto_daily_exceeded', limit: autoLimit }
      }
      return { ok: true, scope: 'auto' }
    }

    // 登录用户：按 uid 走 linkcheck.daily
    if (auth.ok) {
      const daily = await db.rpc('consume_daily_feature_quota', {
        p_uid: auth.uid,
        p_feature: 'linkcheck.daily',
        p_key_prefix: 'link-check:uid:',
      })
      if (daily.error) {
        // fail-closed：配额服务异常不无限放行
        console.error('[check-link] daily quota rpc failed (fail-closed):', daily.error)
        return { ok: false, status: 503, error: 'quota_unavailable' }
      }
      const d = daily.data || {}
      if (d.ok !== true) {
        return d.limited === true
          ? { ok: false, status: 429, limit: d.limit }
          : { ok: false, status: 503, error: 'quota_unavailable' }
      }
      return { ok: true }
    }

    // 带了令牌但验签失败：fail-closed 回 401，绝不静默降级成匿名额度（对齐 extract-video）
    if (auth.reason !== 'missing') {
      return { ok: false, status: 401, error: 'invalid_token' }
    }

    // 确属匿名（无令牌）：走独立匿名配额键，而非直接放行
    const ipHash = sha256Hex(`${clientIp(req)}|${IP_HASH_SALT}`)
    const anon = await db.rpc('consume_rate_limit', {
      p_key: 'link-check:anon:' + ipHash + ':' + shanghaiDateKey(),
      p_limit: ANON_DAILY_LIMIT,
      p_window_secs: ANON_QUOTA_WINDOW_SECS,
    })
    if (anon.error) {
      console.error('[check-link] anon quota rpc failed (fail-closed):', anon.error)
      return { ok: false, status: 503, error: 'quota_unavailable' }
    }
    return anon.data === true
      ? { ok: true, scope: 'anonymous' }
      : { ok: false, status: 429, scope: 'anonymous', limit: ANON_DAILY_LIMIT }
  } catch (e) {
    // 任何异常都 fail-closed，不再 return {ok:true} 静默跳过日配额
    console.error('[check-link] daily quota check failed (fail-closed):', e)
    return { ok: false, status: 503, error: 'quota_unavailable' }
  }
}

/** IP 哈希盐：独立于 report-error / send-feedback，防跨接口关联 */
const IP_HASH_SALT = process.env.IP_HASH_SALT || 'ulink-check-link'

/** HEAD 常被 CDN/WAF 拒或假报；这些状态应再试 GET */
function shouldRetryAsGet(code) {
  return [400, 401, 403, 404, 405, 501].includes(code)
}

function isAbortError(error) {
  const e = error
  return e?.name === 'AbortError' || !!e?.message?.includes('abort')
}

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
      } catch {
        reject(new Error('invalid_json'))
      }
    })
    req.on('error', reject)
  })
}

function clientIp(req) {
  const real = req.headers['x-real-ip']
  if (typeof real === 'string' && real.trim()) return real.trim()
  const xff = String(req.headers['x-forwarded-for'] || '')
  const hops = xff.split(',').map((s) => s.trim()).filter(Boolean)
  if (hops.length) return hops[hops.length - 1]
  return req.headers['cf-connecting-ip'] || req.socket?.remoteAddress || 'unknown'
}

function sha256Hex(s) {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex')
}

/**
 * DNS 校验：解析 hostname 的 A/AAAA，任一记录落入私有段即拒。
 * 与 Deno 版语义一致：解析失败 / 0 条记录 / 命中私网 → 一律拒绝（fail-closed）。
 */
/**
 * DNS 解析与安全判定：区分「解析到内网（SSRF 攻击）」与「域名无解析记录（NXDOMAIN，死链）」。
 */
async function _dnsCheck(hostname) {
  if (hostname === 'localhost') return { safe: false, reason: 'private_host' }
  try {
    const [records, records6] = await Promise.all([
      dns.resolve4(hostname).catch(() => []),
      dns.resolve6(hostname).catch(() => []),
    ])
    const all = [...records, ...records6]
    if (all.length === 0) {
      // 域名在公网无任何 A/AAAA 记录（NXDOMAIN）：明确属于死链，不是内网 SSRF 攻击
      return { safe: false, reason: 'dns_not_found' }
    }
    const safe = isTargetDnsSafeSyncResults(hostname, all)
    if (!safe) return { safe: false, reason: 'private_dns' }
    return { safe: true, records: all }
  } catch {
    return { safe: false, reason: 'dns_not_found' }
  }
}

/** 完整 URL 校验：形状 + DNS 重绑定。抛特定错误 */
async function _validateUrl(raw) {
  const parsed = validateUrlShape(raw)
  const check = await _dnsCheck(parsed.hostname)
  if (!check.safe) {
    if (check.reason === 'dns_not_found') {
      const err = new Error('域名无 DNS 解析记录')
      err.code = 'DNS_NOT_FOUND'
      throw err
    }
    throw new SsrfRejectError('private_dns', '目标 DNS 解析到内网地址')
  }
  // 把本次 DNS 预检通过的 IP 随 URL 一起带下去：fetchPinned 会把连接固定到它，
  // 不再让全局 fetch 对同一域名做第二次解析（DNS rebinding TOCTOU）。
  parsed.__pinnedRecords = check.records
  return parsed
}

const BROWSER_UA = 'Mozilla/5.0 (compatible; LinkVaultCheck/1.1; +https://ulink.ren)'

/** 手动逐跳 fetch：redirect:manual，每跳对 Location 重新走完整 _validateUrl */
async function _fetchWithRedirectGuard(url, method, timeoutMs) {
  let current = url
  let currentMethod = method
  let lastResponse = null
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    // 逐跳都重新 _validateUrl，因此每一跳都带着自己的预检 IP；
    // fetchPinned 用 lookup 固定连接目标，redirect 天然 manual（不跟随）。
    lastResponse = await fetchPinned(current, {
      method: currentMethod,
      timeoutMs,
      headers: {
        'User-Agent': BROWSER_UA,
        Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    })

    if (lastResponse.status >= 300 && lastResponse.status < 400) {
      const loc = lastResponse.headers.get('Location')
      if (!loc || hop === MAX_REDIRECTS) {
        return { response: lastResponse, finalUrl: current, methodUsed: currentMethod }
      }
      const nextUrl = new URL(loc, current.href)
      let validated
      try {
        validated = await _validateUrl(nextUrl.href)
      } catch {
        throw new SsrfRejectError('redirect_denied', '重定向目标不被允许')
      }
      // 303 必须改 GET；301/302 对 HEAD 多数站点期望 GET
      if ([301, 302, 303].includes(lastResponse.status) || currentMethod === 'HEAD') {
        currentMethod = 'GET'
      }
      current = validated
      continue
    }
    return { response: lastResponse, finalUrl: current, methodUsed: currentMethod }
  }
  return { response: lastResponse, finalUrl: current, methodUsed: currentMethod }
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
    // S9：白名单未命中（或未配置）的预检直接拒
    res.writeHead(isOriginAllowed(origin, ALLOWED_ORIGINS) ? 200 : 403, cors)
    res.end()
    return
  }

  // 带 Origin 的浏览器请求必须在白名单内（未配置白名单 = fail-closed）。
  // 仅校验 OPTIONS 不够：任意站点可用 `Content-Type: text/plain` 的简单请求
  // 跳过预检直接 POST，借受害者浏览器消耗 IP 配额并触发服务端外呼。
  if (origin && !isOriginAllowed(origin, ALLOWED_ORIGINS)) {
    sendJson(res, 403, { error: 'Origin not allowed' }, cors)
    return
  }

  if (!ENV_ID || !API_KEY) {
    sendJson(res, 500, { error: 'not_configured' }, cors)
    return
  }

  try {
    // ── 每 IP 限流（fail-closed：本函数会代用户发起出站请求，放行即外呼放大器）──
    const ipHash = sha256Hex(`${clientIp(req)}|${IP_HASH_SALT}`)
    const db = getDb()
    // 全局硬闸必须先于任何按 IP 的计数：否则伪造 IP 仍可逐个新建桶外呼
    if (RATE_LIMIT_GLOBAL_PER_MIN > 0) {
      const grl = await db.rpc('consume_rate_limit', {
        p_key: 'check-link:global',
        p_limit: RATE_LIMIT_GLOBAL_PER_MIN,
        p_window_secs: 60,
      })
      if (grl.error) {
        console.error('[check-link] global rate limit rpc failed (fail-closed):', grl.error)
        sendJson(res, 503, { error: 'Service temporarily unavailable' }, cors)
        return
      }
      if (grl.data !== true) {
        sendJson(res, 429, { error: 'Rate limit exceeded' }, { ...cors, 'Retry-After': '60' })
        return
      }
    }
    const rl = await db.rpc('consume_rate_limit', {
      p_key: `check-link:ip:${ipHash}`,
      p_limit: RATE_LIMIT_PER_MIN,
      p_window_secs: 60,
    })
    if (rl.error) {
      console.error('[check-link] rate limit rpc failed (fail-closed):', rl.error)
      sendJson(res, 503, { error: 'Service temporarily unavailable' }, cors)
      return
    }
    if (rl.data !== true) {
      sendJson(res, 429, { error: 'Rate limit exceeded' }, { ...cors, 'Retry-After': '60' })
      return
    }

    let body
    try {
      body = await readJsonBody(req)
    } catch {
      // 非法 JSON 是客户端输入问题，按 400 返回；旧实现落进外层 catch 变成 500
      sendJson(res, 400, { error: 'invalid_json' }, cors)
      return
    }
    const { url, bookmark_id, mode } = body

    // ── 登录用户每日手动检查额度 / 匿名独立额度（fail-closed；自动巡检不消耗）──
    const dailyQuota = await checkDailyQuota(req, db, mode)
    if (!dailyQuota.ok) {
      const status = dailyQuota.status || 429
      const error = status === 401 ? 'unauthorized' : status === 503 ? 'quota_unavailable' : status === 403 ? 'auto_not_in_plan' : 'linkcheck_daily_exceeded'
      const message = status === 401
        ? '登录状态已失效，请重新登录后重试'
        : status === 503
          ? '服务暂时不可用，请稍后再试'
          : status === 403
            ? '自动巡检为 PRO 专属功能，请升级后使用。'
            : '今日死链检查次数已用完（免费版 3 次/日、PRO 50 次/日），请明天再试或升级。'
      const body = { error, message }
      if (status === 429) body.limit = dailyQuota.limit
      sendJson(res, status, body, status === 429 ? { ...cors, 'Retry-After': '3600' } : cors)
      return
    }

    const startTime = Date.now()
    let parsedUrl
    try {
      parsedUrl = await _validateUrl(url || '')
    } catch (e) {
      if (e.code === 'DNS_NOT_FOUND') {
        const responseTime = Date.now() - startTime
        const details = { response_time: responseTime, error: '域名无 DNS 解析记录' }
        try {
          await db.from('link_check_history').insert({
            user_id: null,
            bookmark_id: bookmark_id || '',
            url: String(url || ''),
            fetch_outcome: 'dns_not_found',
            http_status: 0,
            response_time: responseTime,
            details,
          })
        } catch {}
        sendJson(res, 200, { fetch_outcome: 'dns_not_found', http_status: 0, details }, cors)
        return
      }
      sendJson(res, 400, { error: e.message || 'Invalid URL' }, cors)
      return
    }

    let fetch_outcome = 'connect_error'
    let http_status = 0
    let details = {}

    try {
      let result
      try {
        result = await _fetchWithRedirectGuard(parsedUrl, 'HEAD', DEFAULT_TIMEOUT_MS)
        if (result.methodUsed === 'HEAD' && shouldRetryAsGet(result.response.status)) {
          try {
            result = await _fetchWithRedirectGuard(result.finalUrl, 'GET', DEFAULT_TIMEOUT_MS)
          } catch (getError) {
            // E1：GET 兜底失败不丢 HEAD 已拿到的 evidence；仅安全拒绝上抛
            if (isPrivateReject(getError) || isRedirectDenied(getError)) throw getError
          }
        }
      } catch (headErr) {
        if (isAbortError(headErr) || isPrivateReject(headErr) || isRedirectDenied(headErr)) throw headErr
        result = await _fetchWithRedirectGuard(parsedUrl, 'GET', DEFAULT_TIMEOUT_MS)
      }

      http_status = result.response.status
      fetch_outcome = 'ok'
      details = { response_time: Date.now() - startTime, final_url: result.finalUrl.href }
    } catch (error) {
      const responseTime = Date.now() - startTime
      const isReset = error?.code === 'ECONNRESET' || String(error?.message).includes('ECONNRESET') || String(error?.message).includes('socket hang up')
      if (isAbortError(error)) {
        fetch_outcome = 'timeout'
        details = { response_time: responseTime, error: '请求超时或被中断' }
      } else if (isRedirectDenied(error)) {
        fetch_outcome = 'redirect_denied'
        details = { response_time: responseTime, error: '目标地址被安全策略拒绝' }
      } else if (isPrivateReject(error)) {
        fetch_outcome = 'ssrf_reject'
        details = { response_time: responseTime, error: '目标地址被安全策略拒绝' }
      } else if (isReset) {
        // 连接被对端/防火墙重置阻断（典型的 GFW 阻断标志）
        fetch_outcome = 'gfw_blocked'
        details = { response_time: responseTime, error: '连接被重置或阻断' }
      } else {
        fetch_outcome = 'connect_error'
        // S11：不回传原始 error.message，避免泄露内部主机/路径
        details = { response_time: responseTime, error: '请求失败' }
      }
    }

    // fetch_outcome 为 history 唯一契约列；user_id 暂落 NULL（见文件头）
    const ins = await db.from('link_check_history').insert({
      user_id: null,
      bookmark_id: bookmark_id || '',
      url: parsedUrl.href,
      fetch_outcome,
      http_status,
      response_time: details.response_time,
      details,
    })
    if (ins.error) console.error('[check-link] insert history failed:', ins.error)

    // E2：安全拒绝保持 400（客户端解析不变），其余 200
    const isSecurityReject = fetch_outcome === 'ssrf_reject' || fetch_outcome === 'redirect_denied'
    sendJson(res, isSecurityReject ? 400 : 200, { fetch_outcome, http_status, details }, cors)
  } catch (error) {
    console.error('[check-link] internal error:', error)
    sendJson(res, 500, { error: 'Internal server error' }, cors)
  }
})

const PORT = Number(process.env.PORT) || 9000
server.listen(PORT, () => {
  console.log(`[check-link] listening on :${PORT}`)
})
