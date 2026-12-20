/**
 * extract-video — 视频内容「简介/字幕/评论区」服务端转发提取（CloudBase HTTP 云函数）
 *
 * 从 supabase/functions/extract-video/index.ts 迁移而来。业务逻辑**原样搬**：
 * 短链逐跳解析（每跳 SSRF 校验）、B站适配器（view/热评/CC 字幕/AI 语音小结）、
 * YouTube Data API（无 key 则降级）、r.jina.ai 通用降级（degraded 如实标注）、
 * CORS fail-closed、客户端断连取消。平台解析真源 video-adapters.ts（build-fn-assets 派生）。
 *
 * 迁移差异（与 jina-proxy/check-link 同口径）：
 * 1) 鉴权：Supabase getUser → IP 哈希限流（consume_rate_limit fail-closed），20/min/IP。
 * 2) DNS：Deno.resolveDns → dns.promises（DnsResolver 契约不变）。
 * 3) 断连：req.signal → res 'close' 事件。
 *
 * 原生适配器与通用回退在此编排。用户上传媒体的多模态解析由 AI 工作台处理。
 */

const http = require('http')
const dns = require('dns').promises
const crypto = require('crypto')
const {
  validateInputUrl,
  isUrlDnsSafe,
  detectPlatform,
  isShortLinkHost,
  parseBilibiliVideoId,
  parseYouTubeVideoId,
  parseBilibiliView,
  parseBilibiliComments,
  parseBilibiliSubtitleDoc,
  parseBilibiliAiConclusion,
  parseYouTubeVideo,
  parseYouTubeComments,
} = require('./video-adapters.js')
const { isOriginAllowed, buildCorsHeaders, SsrfRejectError } = require('./ssrf-guard.js')
const { verifyCbToken } = require('./cb-auth.js')
// 客户端 IP 弱信号（真源 cloudbase/_shared/weak-ip.ts，派生件勿手改；可伪造，只作产品限额与日志）
const { weakClientIp } = require('./weak-ip.js')
// 全局日预算（真源 cloudbase/_shared/daily-budget.ts，派生件勿手改）
const { readDailyBudget, consumeDailyBudget, BUDGET_EXHAUSTED_BODY } = require('./daily-budget.js')
/** 全局日预算（同步解析次数）：触顶当天 503，0 = 关闭 */
const DAILY_BUDGET = readDailyBudget(process.env.EXTRACT_VIDEO_DAILY_BUDGET, 3000)
// 身份分层 + 分池全局桶、匿名 PoW 通行证（真源 cloudbase/_shared/tier-gate.ts / abuse-guard.ts，派生件勿手改）
const { resolveIdentity, consumeBuckets, globalKey, rpcConsume } = require('./tier-gate.js')
const { PASS_HEADER, readPassSecrets, readAnonPassMode, admitAnonPass } = require('./abuse-guard.js')

const ENV_ID = process.env.CLOUDBASE_ENV_ID || ''
const API_KEY = process.env.CLOUDBASE_APIKEY || ''
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean)
const YOUTUBE_API_KEY = process.env.YOUTUBE_API_KEY || ''
const RATE_LIMIT_PER_MIN = parseInt(process.env.EXTRACT_VIDEO_RATE_LIMIT_PER_MIN || '20', 10)
// 全局兜底限流/匿名额度：X-Forwarded-For 可被客户端伪造（网关未回填可信 IP 时按 IP 计数的键可绕过），
// 因此再加一层与 IP 无关的全局上限，保证「被刷成免费代理」的成本有界。按 uid 计数的登录用户不受影响。
const RATE_LIMIT_GLOBAL_PER_MIN = parseInt(process.env.EXTRACT_VIDEO_RATE_LIMIT_GLOBAL_PER_MIN || '1200', 10)
const ANON_GLOBAL_DAILY = parseInt(process.env.EXTRACT_VIDEO_ANON_GLOBAL_DAILY || '2000', 10)
// 2026-11-30 P2：全局分钟桶按身份分池且挪到验签之后（原先一个桶在鉴权前扣，匿名刷满连带登录用户 429）。
// EXTRACT_VIDEO_RATE_LIMIT_GLOBAL_PER_MIN 现在只管登录池；匿名池与「离线验签失败」池单独设小。
const RATE_LIMIT_ANON_GLOBAL_PER_MIN = parseInt(process.env.EXTRACT_VIDEO_ANON_GLOBAL_PER_MIN || '300', 10)
const RATE_LIMIT_UNVERIFIED_PER_MIN = parseInt(process.env.EXTRACT_VIDEO_UNVERIFIED_PER_MIN || '120', 10)
/** 匿名通行证开关：off / optional（默认）/ required，语义见 abuse-guard.readAnonPassMode */
const ANON_PASS_MODE = readAnonPassMode(process.env.EXTRACT_VIDEO_ANON_PASS)
const PASS_SECRETS = readPassSecrets(process.env)
const UPSTREAM_TIMEOUT_MS = parseInt(process.env.EXTRACT_VIDEO_TIMEOUT_MS || '12000', 10)
// 日配额：metric 名与 plans.features 对齐（free=1，PRO=10）
const QUOTA_METRIC = 'video.extract.daily'
// 窗口略大于 1 天；key 里带日期，等于「自然日固定桶」而不是滚动 24h
const QUOTA_WINDOW_SECS = 90000
const FREE_DAILY_FALLBACK = parseInt(process.env.EXTRACT_VIDEO_FREE_DAILY || '1', 10)
const ANON_DAILY_LIMIT = parseInt(process.env.EXTRACT_VIDEO_ANON_DAILY_LIMIT || '1', 10)
// 充值/权益过期时回落免费额度，而不是沿用过期 PRO 额度
const QUOTA_ENFORCE = (process.env.EXTRACT_VIDEO_QUOTA_ENFORCE || 'true') !== 'false'
const GENERIC_MAX_CHARS = 30000
const MAX_SHORT_LINK_HOPS = 5
const IP_HASH_SALT = process.env.IP_HASH_SALT || 'ulink-extract-video'

const BROWSER_UA = 'Mozilla/5.0 (compatible; ulink-extract/1.0; +https://ulink.ren)'

const nodeDnsResolver = {
  resolve: (hostname, type) => (type === 'A' ? dns.resolve4(hostname) : dns.resolve6(hostname)),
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

/** 短链解析：b23.tv 等逐跳跟随到 canonical 视频页；每跳重验 URL + DNS（fail-closed） */
async function resolveShortLink(parsed, signal) {
  if (!isShortLinkHost(parsed.hostname)) return parsed
  let current = parsed
  for (let hop = 0; hop < MAX_SHORT_LINK_HOPS; hop++) {
    if (!(await isUrlDnsSafe(current, nodeDnsResolver))) {
      // DNS/私网校验失败必须 fail-closed 抛错；不能 break 后仍返回 current 继续抓取
      throw new SsrfRejectError('private_dns', '目标 DNS 解析到内网地址或无法解析')
    }
    try {
      const res = await fetch(current.href, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'User-Agent': BROWSER_UA },
        signal: AbortSignal.any([signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
      })
      const loc = res.headers.get('Location')
      if (![301, 302, 303, 307, 308].includes(res.status) || !loc) break
      current = validateInputUrl(new URL(loc, current.href).href)
    } catch (e) {
      break
    }
  }
  return current
}

/** 带 HTTP 状态/错误原因的 JSON 抓取：适配器失败时排障要靠它（原先只返回 null，线上无从定位） */
async function fetchJsonDetailed(url, signal, extraHeaders) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json', ...(extraHeaders || {}) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
    })
    const status = res.status
    if (!res.ok) {
      // 非 2xx 时读完并丢弃 body，避免连接悬挂（bilibili 风控会回 -412 / 空 body）
      await res.text().catch(() => '')
      return { ok: false, status, json: null }
    }
    const json = await res.json().catch(() => null)
    return { ok: true, status, json }
  } catch (e) {
    return {
      ok: false,
      status: 0,
      json: null,
      error: e && e.name === 'TimeoutError' ? 'timeout' : (e && e.message) || 'network_error',
    }
  }
}

async function fetchJson(url, signal, extraHeaders) {
  const r = await fetchJsonDetailed(url, signal, extraHeaders)
  return r.json
}

async function fetchText(url, signal, extraHeaders) {
  try {
    const res = await fetch(url, {
      headers: { 'User-Agent': BROWSER_UA, Accept: 'application/json, text/plain', ...(extraHeaders || {}) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
    })
    if (!res.ok) return null
    return await res.text()
  } catch (e) {
    return null
  }
}

// B站 API 对「没有浏览器特征头」的云机房请求会回 -412 或风控空响，补 Referer/Origin/Accept-Language
const BILIBILI_HEADERS = {
  Referer: 'https://www.bilibili.com/',
  Origin: 'https://www.bilibili.com',
  'Accept-Language': 'zh-CN,zh;q=0.9',
}

let _db = null
function getDb() {
  if (_db) return _db
  const cloudbase = require('@cloudbase/node-sdk')
  const app = cloudbase.init({ env: ENV_ID, accessKey: API_KEY })
  _db = app.rdb()
  return _db
}

/** 上海时区（UTC+8，无夏令时）自然日 key，与用户认知的「今天」一致 */
function shanghaiDateKey(now) {
  const ts = (typeof now === 'number' ? now : Date.now()) + 8 * 3600 * 1000
  return new Date(ts).toISOString().slice(0, 10)
}

/**
 * 日配额校验：登录用户按 plans.features['video.extract.daily']，匿名按 IP。
 * 返回 { ok:true } 放行；否则带 HTTP 状态：
 *   429 当天额度用完 / 401 令牌无效 / 503 配额服务不可用（fail-closed，绝不无限放行）
 */
async function checkDailyQuota(req, db, ipHash, identity) {
  if (!QUOTA_ENFORCE) return { ok: true, scope: 'disabled', limit: 0 }
  const date = shanghaiDateKey()
  // 身份已在入口 resolveIdentity 里解析过，这里不重复验签
  const auth = identity.kind === 'authed'
    ? { ok: true, uid: identity.uid }
    : { ok: false, reason: identity.kind === 'invalid' ? identity.reason : 'missing' }

  if (auth.ok) {
    const ent = await db.rpc('resolve_entitlement', { p_uid: auth.uid })
    if (ent.error) {
      console.error('[extract-video] resolve_entitlement failed (fail-closed):', ent.error)
      return { ok: false, status: 503, error: 'quota_unavailable' }
    }
    const features = (ent.data && ent.data.features) || {}
    const status = (ent.data && ent.data.status) || 'active'
    // 订阅过期或已退款均回落免费额度，不沿用付费档位额度
    const downgraded = !ent.data || status !== 'active'
    const limit = downgraded ? FREE_DAILY_FALLBACK : Number(features[QUOTA_METRIC] ?? FREE_DAILY_FALLBACK)
    if (!Number.isFinite(limit) || limit <= 0) {
      return { ok: false, status: 429, scope: 'user', limit: 0 }
    }
    const rl = await db.rpc('consume_rate_limit', {
      p_key: 'extract-video:uid:' + auth.uid + ':' + date,
      p_limit: limit,
      p_window_secs: QUOTA_WINDOW_SECS,
    })
    if (rl.error) {
      console.error('[extract-video] quota rpc failed (fail-closed):', rl.error)
      return { ok: false, status: 503, error: 'quota_unavailable' }
    }
    if (rl.data !== true) return { ok: false, status: 429, scope: 'user', limit }
    return { ok: true, scope: 'user', limit, refund: { uid: auth.uid, keys: ['extract-video:uid:' + auth.uid + ':' + date] } }
  }

  // 带了令牌但验不过：fail-closed，不静默降级成匿名额度
  if (auth.reason !== 'missing') {
    return { ok: false, status: 401, error: 'invalid_token' }
  }

  if (ANON_DAILY_LIMIT <= 0) {
    return { ok: false, status: 401, error: 'login_required' }
  }
  // 全局匿名兜底（与 IP 无关）：X-Forwarded-For 可伪造，仅按 IP 计数可被换 IP 绕过；
  // 这一层保证匿名通道的总外呼成本有上限，登录用户走 uid 额度不受影响。
  if (ANON_GLOBAL_DAILY > 0) {
    const gr = await db.rpc('consume_rate_limit', {
      p_key: 'extract-video:anon-global:' + date,
      p_limit: ANON_GLOBAL_DAILY,
      p_window_secs: QUOTA_WINDOW_SECS,
    })
    if (gr.error) {
      console.error('[extract-video] anon global quota rpc failed (fail-closed):', gr.error)
      return { ok: false, status: 503, error: 'quota_unavailable' }
    }
    if (gr.data !== true) return { ok: false, status: 429, error: 'anon_global_quota', limit: ANON_DAILY_LIMIT }
  }
  const rl = await db.rpc('consume_rate_limit', {
    p_key: 'extract-video:anon:' + ipHash + ':' + date,
    p_limit: ANON_DAILY_LIMIT,
    p_window_secs: QUOTA_WINDOW_SECS,
  })
  if (rl.error) {
    console.error('[extract-video] anon quota rpc failed (fail-closed):', rl.error)
    return { ok: false, status: 503, error: 'quota_unavailable' }
  }
  if (rl.data !== true) return { ok: false, status: 429, scope: 'anonymous', limit: ANON_DAILY_LIMIT }
  return {
    ok: true,
    scope: 'anonymous',
    limit: ANON_DAILY_LIMIT,
    refund: {
      uid: 'anon:' + ipHash.slice(0, 16),
      keys: [
        ...(ANON_GLOBAL_DAILY > 0 ? ['extract-video:anon-global:' + date] : []),
        'extract-video:anon:' + ipHash + ':' + date,
      ],
    },
  }
}

/**
 * 同步解析的日额度在「服务端原因失败」时退还（2026-12-08 入口层审计）：
 * 旧实现扣完日额度后，全局日预算耗尽（503）、所有抓取通道失败（502）、内部异常（500）都不退——
 * 免费档一天只有 1 次。按扣减时的精确键退（跨零点也退回原日子），每个键一次。
 */
async function refundSyncQuota(db, refund) {
  if (!refund || !Array.isArray(refund.keys)) return
  for (const key of refund.keys) {
    try {
      const r = await db.rpc('refund_deep_quota', {
        p_uid: refund.uid,
        p_job_id: 'sync-failed-' + Date.now() + '-' + crypto.randomBytes(5).toString('hex'),
        p_key: key,
        p_window_secs: QUOTA_WINDOW_SECS,
      })
      if (r.error) console.error('[extract-video] sync quota refund failed:', r.error)
    } catch (e) {
      console.error('[extract-video] sync quota refund error:', (e && e.message) || e)
    }
  }
}

const server = http.createServer(async (req, res) => {
  const origin = req.headers['origin'] || null
  const cors = buildCorsHeaders(origin, ALLOWED_ORIGINS)

  if (req.method === 'OPTIONS') {
    res.writeHead(isOriginAllowed(origin, ALLOWED_ORIGINS) ? 200 : 403, cors)
    res.end()
    return
  }
  // CORS fail-closed（2026-12-08 入口层审计）：本函数开放匿名通道，原先只在预检时看 Origin——
  // 任意站点用 text/plain 简单请求跳过预检即可借访客浏览器消耗匿名全局桶 / 匿名日额度并触发外呼
  //（check-link / jina-proxy 早已在此拦截，本函数漏了）。
  if (origin && !isOriginAllowed(origin, ALLOWED_ORIGINS)) {
    sendJson(res, 403, { error: 'Origin not allowed' }, cors)
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method_not_allowed' }, { ...cors, Allow: 'POST, OPTIONS' })
    return
  }
  if (!ENV_ID || !API_KEY) {
    sendJson(res, 500, { error: 'not_configured' }, cors)
    return
  }

  const upstreamAbort = new AbortController()
  res.on('close', () => {
    if (!res.writableEnded) upstreamAbort.abort()
  })

  // 已扣的同步解析日额度（checkDailyQuota 返回的精确键）；服务端原因失败时退一次
  let syncQuotaRefund = null
  const refundSyncOnce = async (db) => {
    const r = syncQuotaRefund
    syncQuotaRefund = null
    if (r) await refundSyncQuota(db, r)
  }

  try {
    let body
    try {
      body = await readJsonBody(req)
    } catch (e) {
      sendJson(res, 400, { error: 'Invalid JSON body' }, cors)
      return
    }
    const action = typeof body.action === 'string' ? body.action.trim() : ''

    if (action === 'deep' || action === 'deep_status' || action === 'deep_upload') {
      sendJson(res, 410, { error: '旧版视频深度解析已退役', code: 'deep_unavailable' }, cors)
      return
    }

    const ipHash = sha256Hex(weakClientIp(req) + '|' + IP_HASH_SALT)
    const db = getDb()
    const signal = upstreamAbort.signal

    // ── 准入（fail-closed：转发层宁可暂时不可用，也不无限放行）──
    // 顺序：廉价验签 → 分池全局桶 → 个人分钟桶（登录按 uid；匿名 = 通行证 + 弱 IP 哈希，两层叠加）。
    // 见 docs/CSP_ANTIABUSE_DESIGN.md §4.4 / §7.3。
    const consume = rpcConsume(db)
    const idr = await resolveIdentity(req.headers.authorization, {
      fn: 'extract-video',
      verify: (h, o) => verifyCbToken(h, { envId: ENV_ID, ...o }),
      consume,
      unverifiedPerMin: RATE_LIMIT_UNVERIFIED_PER_MIN,
    })
    if (!idr.ok) {
      if (idr.status === 503) console.error('[extract-video] identity/rate rpc failed (fail-closed)')
      sendJson(res, idr.status, { error: idr.status === 429 ? 'Rate limit exceeded' : '提取服务暂时不可用，请稍后再试' },
        idr.status === 429 ? { ...cors, 'Retry-After': '60' } : cors)
      return
    }
    const identity = idr.identity
    // 无效令牌按匿名池计数；是否 401 由后面的日配额判定（与原语义一致）
    const authed = identity.kind === 'authed'
    const gate = await consumeBuckets(consume, [
      { key: globalKey('extract-video', authed ? 'authed' : 'anon'), limit: authed ? RATE_LIMIT_GLOBAL_PER_MIN : RATE_LIMIT_ANON_GLOBAL_PER_MIN },
      ...(authed ? [{ key: 'extract-video:uid:' + identity.uid, limit: RATE_LIMIT_PER_MIN }] : []),
    ])
    if (!gate.ok) {
      if (gate.status === 503) console.error('[extract-video] rate limit rpc failed (fail-closed)')
      sendJson(res, gate.status, { error: gate.status === 429 ? 'Rate limit exceeded' : '提取服务暂时不可用，请稍后再试' },
        gate.status === 429 ? { ...cors, 'Retry-After': '60' } : cors)
      return
    }
    if (identity.kind === 'anon') {
      // 通行证只对同步解析计额（深度解析必须登录，匿名提交会在 checkDeepQuota 401，不白扣通行证）
      if (action !== 'deep') {
        const ap = await admitAnonPass(req.headers[PASS_HEADER], {
          scope: 'extract-video',
          mode: ANON_PASS_MODE,
          secrets: PASS_SECRETS,
          consume,
        })
        if (ap.kind === 'reject') {
          if (ap.status === 503) console.error('[extract-video] anon pass unavailable (fail-closed):', ap.error)
          sendJson(res, ap.status, { error: ap.error }, cors)
          return
        }
      }
      const ipGate = await consumeBuckets(consume, [{ key: 'extract-video:ip:' + ipHash, limit: RATE_LIMIT_PER_MIN }])
      if (!ipGate.ok) {
        sendJson(res, ipGate.status, { error: ipGate.status === 429 ? 'Rate limit exceeded' : '提取服务暂时不可用，请稍后再试' },
          ipGate.status === 429 ? { ...cors, 'Retry-After': '60' } : cors)
        return
      }
    }

    if (action && action !== 'extract') {
      sendJson(res, 400, { error: 'Unsupported action', code: 'unsupported_action' }, cors)
      return
    }

    const rawUrl = typeof body.url === 'string' ? body.url.trim() : ''

    let parsed
    try {
      parsed = validateInputUrl(rawUrl)
    } catch (e) {
      sendJson(res, 400, { error: (e && e.message) || 'Invalid URL' }, cors)
      return
    }
    // 统一 DNS/私网校验：非短链路径此前完全没校验（字符串校验可被 DNS 重绑定绕过），
    // 所有入口 URL 先过一遍；短链后续每跳再由 resolveShortLink 逐跳复核。
    if (!(await isUrlDnsSafe(parsed, nodeDnsResolver))) {
      throw new SsrfRejectError('private_dns', '目标 DNS 解析到内网地址或无法解析')
    }

    // 日配额：按登录 uid（免费 1/日、PRO 10/日）或匿名 IP，抓取前拦截
    const quota = await checkDailyQuota(req, db, ipHash, identity)
    if (!quota.ok) {
      const status = quota.status || 500
      const message =
        quota.error === 'quota_unavailable'
          ? '解析服务暂时不可用，请稍后再试'
          : quota.error === 'invalid_token'
            ? '登录状态已失效，请重新登录后重试'
            : quota.error === 'login_required'
              ? '请先登录后再使用视频解析'
              : quota.error === 'anon_global_quota'
                ? '今日匿名视频解析服务繁忙，请登录后使用或稍后再试'
                : '今日视频解析额度已用完（免费 1 次/日，PRO 10 次/日），明天再来或升级 PRO'
      sendJson(
        res,
        status,
        { error: message, quota: { limit: quota.limit, scope: quota.scope || null } },
        status === 429 ? { ...cors, 'Retry-After': '3600' } : cors,
      )
      return
    }

    syncQuotaRefund = quota.refund || null

    // 全局日预算：通过个人额度之后、真正外呼之前扣（与身份无关的最后一道闸）
    const budget = await consumeDailyBudget(db, 'extract-video', DAILY_BUDGET)
    if (budget !== 'ok') {
      await refundSyncOnce(db)
      sendJson(res, 503, budget === 'exhausted' ? BUDGET_EXHAUSTED_BODY : { error: '提取服务暂时不可用，请稍后再试' }, cors)
      return
    }

    const resolved = await resolveShortLink(parsed, signal)
    const platform = detectPlatform(resolved)
    // 平台专用适配器是否真的跑过（B站恒有；YouTube 只有配了 Data API key 才跑）——
    // 决定 jina 兜底时 fallback_reason 是 adapter_empty 还是 worker_unavailable
    const adapterAttempted = platform === 'bilibili' || (platform === 'youtube' && !!YOUTUBE_API_KEY)

    // B站适配器：view API + 热评 + CC 字幕 + 官方 AI 语音小结
    if (platform === 'bilibili') {
      const ids = parseBilibiliVideoId(resolved)
      if (ids) {
        const viewQuery = ids.bvid ? 'bvid=' + ids.bvid : 'aid=' + ids.aid
        const viewResp = await fetchJsonDetailed(
          'https://api.bilibili.com/x/web-interface/view?' + viewQuery,
          signal,
          BILIBILI_HEADERS,
        )
        const view = parseBilibiliView(viewResp.json)
        if (view) {
          const conclusionQuery = view.cid
            ? (ids.bvid ? 'bvid=' + ids.bvid + '&cid=' + view.cid : 'aid=' + view.aid + '&cid=' + view.cid)
            : null
          const results = await Promise.all([
            fetchJson(
              'https://api.bilibili.com/x/v2/reply?type=1&oid=' + view.aid + '&sort=1&ps=20&pn=1',
              signal,
              BILIBILI_HEADERS,
            ),
            conclusionQuery
              ? fetchJson(
                  'https://api.bilibili.com/x/web-interface/view/conclusion/get?' + conclusionQuery,
                  signal,
                  BILIBILI_HEADERS,
                )
              : Promise.resolve(null),
            ...view.subtitleUrls.slice(0, 2).map((u) => fetchText(u, signal, BILIBILI_HEADERS)),
          ])
          const commentsJson = results[0]
          const conclusionJson = results[1]
          const subtitleDocs = results.slice(2)

          const ccSubtitles = subtitleDocs
            .map((d) => (d ? parseBilibiliSubtitleDoc(d) : ''))
            .filter(Boolean)
            .join('\n')
          const aiConclusion = parseBilibiliAiConclusion(conclusionJson)
          const subtitles = [ccSubtitles, aiConclusion].filter(Boolean).join('\n\n')

          // 有 CC 字幕轨却一个字都没解析出来：这是解析器/上游格式问题，必须能在线上日志定位
          if (view.subtitleUrls.length > 0 && !ccSubtitles) {
            console.error(
              '[extract-video] bilibili cc subtitles parsed empty:',
              JSON.stringify({ url: resolved.href, subtitleUrls: view.subtitleUrls.length }),
            )
          }

          sendJson(res, 200, {
            source: 'bilibili',
            provider: 'bilibili-native',
            url: resolved.href,
            title: view.title,
            description: view.desc,
            subtitles,
            comments: parseBilibiliComments(commentsJson),
            degraded: false,
          }, cors)
          return
        }
        // 适配器失败原因（HTTP 状态 / bilibili code / 响应对不上结构）打日志，保持失败后回落 worker 的既有顺序
        console.error(
          '[extract-video] bilibili view adapter empty:',
          JSON.stringify({
            url: resolved.href,
            httpStatus: viewResp.status,
            biliCode: viewResp.json && viewResp.json.code,
            biliMessage: viewResp.json && viewResp.json.message,
            error: viewResp.error || null,
          }),
        )
      }
    }

    // YouTube 适配器：Data API v3（需 key，未配置则降级）
    if (platform === 'youtube' && YOUTUBE_API_KEY) {
      const vid = parseYouTubeVideoId(resolved)
      const key = encodeURIComponent(YOUTUBE_API_KEY)
      const results = await Promise.all([
        fetchJson('https://www.googleapis.com/youtube/v3/videos?part=snippet&id=' + vid + '&key=' + key, signal),
        fetchJson('https://www.googleapis.com/youtube/v3/commentThreads?part=snippet&videoId=' + vid + '&order=relevance&maxResults=20&key=' + key, signal),
      ])
      const video = parseYouTubeVideo(results[0])
      if (video) {
        sendJson(res, 200, {
          source: 'youtube',
          provider: 'youtube-api',
          url: resolved.href,
          title: video.title,
          description: video.description,
          subtitles: '',
          comments: parseYouTubeComments(results[1]),
          degraded: false,
        }, cors)
        return
      }
      console.error('[extract-video] youtube api adapter empty:', resolved.href)
    }

    // 保持已发布客户端识别的回退原因。
    const fallbackReason = adapterAttempted ? 'adapter_empty' : 'worker_unavailable'
    try {
      const up = await fetch('https://r.jina.ai/' + resolved.href, {
        headers: { Accept: 'text/markdown, text/plain, */*', 'X-No-Cache': 'true' },
        signal: AbortSignal.any([signal, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)]),
      })
      if (up.ok) {
        const text = await up.text()
        if (text && text.trim()) {
          const titleMatch = text.match(/^Title:\s*(.+)$/im) || text.match(/^#\s+(.+)$/m)
          const descMatch = text.match(/^Description:\s*(.+)$/im)
          sendJson(res, 200, {
            source: 'generic',
            provider: 'jina',
            url: resolved.href,
            title: titleMatch ? titleMatch[1].trim() : '',
            description: descMatch ? descMatch[1].trim() : '',
            subtitles: '',
            comments: [],
            markdown: text.slice(0, GENERIC_MAX_CHARS),
            degraded: true,
            fallback_reason: fallbackReason,
          }, cors)
          return
        }
      }
      await refundSyncOnce(getDb())
      sendJson(res, 502, { error: '页面读取失败 (HTTP ' + up.status + ')' }, cors)
    } catch (e) {
      await refundSyncOnce(getDb())
      if (!res.headersSent) sendJson(res, 502, { error: '页面读取超时或网络异常' }, cors)
    }
  } catch (error) {
    // 入口 / 短链逐跳的 DNS/私网拒绝：对外统一 400，不落到「Internal server error」
    if (error instanceof SsrfRejectError) {
      sendJson(res, 400, { error: '目标地址被安全策略拒绝', code: 'ssrf_reject' }, cors)
      return
    }
    console.error('[extract-video] internal error:', error)
    await refundSyncOnce(getDb())
    if (!res.headersSent) sendJson(res, 500, { error: 'Internal server error' }, cors)
  }
})

const PORT = Number(process.env.PORT) || 9000
server.listen(PORT, () => {
  console.log('[extract-video] listening on :' + PORT)
})
