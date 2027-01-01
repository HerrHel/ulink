/**
 * ai-chat — 小米 MiMo 大模型的服务端安全转发（CloudBase HTTP 云函数，密钥永不出后端）
 *
 * 从 supabase/functions/ai-chat/index.ts 迁移而来。业务逻辑**原样搬**：
 * SSE 流式透传、请求体校验/token 预算/model 白名单（chat-guard.ts 真源派生）、
 * CORS fail-closed、上游超时 + 客户端断连取消（断连后不空耗配额）、
 * 上游错误体不透传（S11，可能含 key 片段）。
 *
 * 迁移差异（与 read-page/check-link 同口径）：
 * 1) 鉴权：Supabase getUser → IP 哈希限流（consume_rate_limit fail-closed），
 *    频次收紧到 30/min/IP（原 30/min/user）。转发计费通道宁可暂时不可用也不无限放行。
 * 2) SSE 透传：Deno Response(body) → Node Readable.fromWeb(upstream.body).pipe(res)。
 * 3) 断连：req.signal → res 'close' 事件。
 *
 * 计费改造（2026-11-07）：
 * - 两段式：enforce 下用 reserve_quota 预扣 ai.tokens（取代原 ai_quota_check），
 *   请求所有出口经 finalize() 幂等调 settle_quota 按实际用量冲正，堵住「发起即断连」白嫖。
 * - 结构化单行 JSON 日志 + X-Ulink-Trace-Id 全链路透传；匿名请求叠加 IP 无关的全局限流。
 * - SSE 流式透传与错误帧行为（handleStreamError/classifyStreamError）保持不变。
 */

const http = require('http')
const crypto = require('crypto')
const { Readable, Transform } = require('stream')
const { validateChatBody, isOriginAllowed, buildCorsHeaders } = require('./chat-guard.js')
const { verifyCbToken } = require('./cb-auth.js')
const { sanitizeTurnId, classifyTurnRequest } = require('./turn-billing.js')
const { recordFailure } = require('./chat-failure.js')
const { createChatMeter, settledTokens, shouldReleaseCharge } = require('./chat-meter.js')

const ENV_ID = process.env.CLOUDBASE_ENV_ID || ''
const API_KEY = process.env.CLOUDBASE_APIKEY || ''
const LLM_API_KEY = process.env.LLM_API_KEY || ''
const LLM_BASE_URL = (process.env.LLM_BASE_URL || 'https://api.xiaomimimo.com/v1').replace(/\/+$/, '')
const LLM_MODEL = process.env.LLM_MODEL || 'mimo-v2.6-flash'
const ALLOWED_MODELS = (process.env.LLM_ALLOWED_MODELS || '').split(',').map((s) => s.trim()).filter(Boolean)
/** 环境变量优先；未注入时回落到主站/默认域/本地 dev，避免「空配置 = 任意 Origin」 */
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
const RATE_LIMIT_PER_MIN = parseInt(process.env.AI_CHAT_RATE_LIMIT_PER_MIN || '30', 10)
/** 匿名全局限流：与 IP 无关，兜底 XFF 可伪造（AGENTS.md 2026-10-30 实测），默认 120/min */
// 全局日预算（真源 cloudbase/_shared/daily-budget.ts，派生件勿手改）
const { readDailyBudget, consumeDailyBudget, BUDGET_EXHAUSTED_BODY } = require('./daily-budget.js')
/** 全局日预算（AI 请求次数）：触顶当天 503，0 = 关闭 */
const DAILY_BUDGET = readDailyBudget(process.env.AI_CHAT_DAILY_BUDGET, 5000)
/**
 * 上游超时（ms）。AbortSignal 会覆盖整个流式 body：一旦超时，正在输出的回答会被掐断。
 * 默认 115s 留 5s 余量给函数 120s 上限（scripts/deploy-cloudbase-fn.mjs 的 FN_PROFILE），
 * 保证能在被 SCF 杀掉前补发 SSE 错误帧、把「中断」如实告知客户端。
 */
const UPSTREAM_TIMEOUT_MS = parseInt(process.env.AI_CHAT_TIMEOUT_MS || '115000', 10)
/**
 * 音频物化：前端只传存储 URL，函数侧下载转 base64。
 * 起因（2026-11-03 实测）：CloudBase HTTP 访问服务入站 body 上限约 512KB~1MB
 * （511KB 通过、1023KB 返回 430/406），而 MiMo 的 input_audio 只认 base64
 * （远程 URL 报「`data` is not set」），且 MiMo 侧能处理 8.53MB / 11.9M 字符。
 * 若由前端传 base64，3.5MB 以上的音频会被网关直接拒收 → 该上限形同虚设。
 */
const MAX_AUDIO_FETCH_BYTES = parseInt(process.env.AI_CHAT_MAX_AUDIO_BYTES || '10485760', 10)
const AUDIO_FETCH_TIMEOUT_MS = parseInt(process.env.AI_CHAT_AUDIO_FETCH_TIMEOUT_MS || '25000', 10)
/**
 * 视频关键帧同样由函数代拉后内联。原先把十几个地址交给模型端逐个去拉，任何一张拉不到
 * 整个请求就被打回；这里拉不到的保留原地址，不会比原来更差。
 */
const MAX_IMAGE_FETCH_BYTES = 400 * 1024
const IMAGE_FETCH_TIMEOUT_MS = 8000
/** 允许代拉的存储域名（防 SSRF：客户端给的 URL 不得指向任意/内网主机） */
const AUDIO_URL_HOSTS = ['tcloudbasegateway.com', 'tcb.qcloud.la', 'myqcloud.com', 'tencentcloudbase.com']
/**
 * 计费模式：
 *   shadow  —— 只记录用量、不做任何额度判断（默认，绝不影响用户体验）
 *   enforce —— 两段式：reserve_quota 预扣 ai.tokens + settle_quota 按实际用量冲正结算
 */
const BILLING_MODE = (process.env.BILLING_MODE || 'shadow').toLowerCase()

/**
 * 影子计量（ai.requests / ai.chars）的兜底账期：北京时间 YYYY-MM。
 * 2026-12-08 起 ai.tokens.monthly 的账期不再由本函数决定——reserve_quota 传 p_period=null，
 * 由库按账号时区自然月生成并在返回值里带回（与 ai.requests.monthly 同一个「每月重置」时刻，
 * DB_AUDIT F-10 残余）。只有没走预扣的请求（试用 / 预扣前就结束）才用这个兜底给影子计量分桶。
 */
function shanghaiPeriod(now) {
  return new Date((now || Date.now()) + 8 * 3600 * 1000).toISOString().slice(0, 7)
}

/** 影子计量：只写账本，任何失败都只 console.warn，不影响主流程 */
async function recordUsage(db, uid, metric, amount, ref, period) {
  try {
    await db.rpc('record_usage', {
      p_uid: uid,
      p_metric: metric,
      p_amount: amount,
      p_ref: ref,
      p_period: period,
    })
  } catch (e) {
    console.warn('[ai-chat] record_usage failed:', (e && e.message) || e)
  }
}

/**
 * 两段式结算：只追加冲正行（SQL 按 ref 幂等，且无 reserve 行时直接 no-op）。
 * 冲正行一律记到预扣行的账期（20261208000001），period 参数只为兼容旧签名。
 * 返回是否成功；RPC 失败由调用方以 logEvent('warn') 输出（底层即 console.warn），不影响响应。
 */
async function settleQuota(db, ref, actual, period) {
  try {
    const r = await db.rpc('settle_quota', { p_ref: ref, p_actual: actual, p_period: period })
    return !r.error
  } catch (e) {
    return false
  }
}

/**
 * 计费口径的递归字符近似：统计整个上游 payload（含 tools schema、媒体块内联 base64/URL）。
 * 与 chat-guard.textLength 不同——后者对媒体块返回 0 用于「校验预算」；
 * 这里 base64 字符必须计入，否则会低估实际发给上游的载荷（虚低 token 预扣）。
 */
function approximateTextLength(value) {
  if (value === null || value === undefined) return 0
  if (typeof value === 'string') return value.length
  if (Array.isArray(value)) return value.reduce((n, v) => n + approximateTextLength(v), 0)
  if (typeof value === 'object') return Object.values(value).reduce((n, v) => n + approximateTextLength(v), 0)
  return String(value).length
}

// ── 媒体固定 token 估算（单位：token）────────────────────────────────────
// settledTokens（chat-meter）按 inChars / 2 折算输入，故媒体估算计入 inChars 前统一 ×2。
// ⚠️ 绝不能把内联 base64 当文本按字符折算：音频 data 可达 11.9M 字符，按「字符/2」
// ≈5.95M token，free 5 万 / PRO 20 万的额度一次就被打穿。媒体一律「类型固定 + 封顶」，
// 与 base64 长度脱钩。
const MEDIA_TOKENS_PER_IMAGE = 1024        // 图片：每张固定
const MEDIA_TOKENS_PER_VIDEO = 2048        // 视频：每个固定
const MEDIA_AUDIO_BYTES_PER_TOKEN = 8192   // 音频：按解码字节粗估
const MEDIA_TOKENS_PER_AUDIO_CAP = 2048    // 音频：单段硬封顶
const MEDIA_TOKENS_TOTAL_CAP = 16384       // 单请求媒体合计封顶（防多图/多视频叠加）

/** 从 base64 data URL 估计解码字节数；仅用于音频字节折算且立即封顶，绝不把 base64 字符数当文本 token */
function mediaDataBytes(dataUrl) {
  const s = typeof dataUrl === 'string' ? dataUrl : ''
  const comma = s.indexOf(',')
  if (comma < 0 || !/^data:[^;]*;base64/i.test(s.slice(0, comma))) return 0
  // 只把 base64 长度换算成解码字节（×3/4）；随后还要除以系数并双重封顶，不是「字符/2」线性折算
  return Math.floor(((s.length - comma - 1) * 3) / 4)
}

/**
 * 计费口径的字符数：文本 + 媒体的「有上限固定 token 等价量」。
 * 图片按张、视频按个、音频按字节折算并封顶，全部计入 inChars 的 token 等价量；
 * 绝不以 base64 字符数线性折算（会一次打穿额度）。
 */
function approximateBillableTextLength(payload) {
  let total = 0
  let mediaTokens = 0
  const messages = Array.isArray(payload?.messages) ? payload.messages : []
  for (const m of messages) {
    const content = m?.content
    if (typeof content === 'string') {
      total += content.length
    } else if (Array.isArray(content)) {
      for (const part of content) {
        if (part?.type === 'text') {
          total += String(part.text || '').length
        } else if (part?.type === 'image_url' || part?.type === 'image') {
          mediaTokens += MEDIA_TOKENS_PER_IMAGE
        } else if (part?.type === 'video_url') {
          mediaTokens += MEDIA_TOKENS_PER_VIDEO
        } else if (part?.type === 'input_audio' || part?.type === 'audio_url') {
          const bytes = mediaDataBytes(part?.input_audio?.data || part?.audio_url?.data)
          // 按字节折算但单段硬封顶；无可用字节时给固定下限，始终与 base64 长度脱钩
          mediaTokens += Math.min(
            MEDIA_TOKENS_PER_AUDIO_CAP,
            Math.max(64, Math.ceil(bytes / MEDIA_AUDIO_BYTES_PER_TOKEN)),
          )
        }
      }
    }
    if (Array.isArray(m?.tool_calls)) total += JSON.stringify(m.tool_calls).length
  }
  // tools schema 每轮必发，按一次固定开销计入（发送摘要里也是同一口径）
  if (Array.isArray(payload?.tools)) total += JSON.stringify(payload.tools).length
  // 媒体合计先封顶，再 ×2 折算成字符口径（finalize 里按 /2 折回 token）
  total += Math.min(mediaTokens, MEDIA_TOKENS_TOTAL_CAP) * 2
  return total
}

/** 清洗外部传入的 trace_id：只留 [A-Za-z0-9_.-]、限长，防日志注入；空则回退 randomUUID */
function sanitizeTraceId(raw) {
  const s = Array.isArray(raw) ? raw[0] : String(raw || '')
  return s.replace(/[^\w.-]/g, '').slice(0, 128)
}

/** 本次请求唯一 ref（提前到 reserve 之前生成，所有出口共用） */
function makeRef() {
  return 'chat-' + Date.now().toString(36) + '-' + crypto.randomBytes(6).toString('hex')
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

/** 请求体上限：网关入站本身约 512KB~1MB（见 MAX_AUDIO_FETCH_BYTES 注释），2MB 只是函数侧兜底 */
const MAX_BODY_BYTES = 2_000_000

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    // 按 Buffer 分片收集、结束一次性 utf8 解码：`raw += chunk` 会对每个 Buffer 独立
    // utf8 解码，中文/emoji 跨 TCP 分片边界时被拆成 U+FFFD。
    const chunks = []
    let size = 0
    let rejected = false
    req.on('data', (c) => {
      if (rejected) return
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c)
      size += buf.length
      if (size > MAX_BODY_BYTES) {
        // 超限后不再缓存后续分片（旧实现先 push 再判断，超限后仍会多攒一片）
        rejected = true
        chunks.length = 0
        reject(new Error('body_too_large'))
        req.destroy()
        return
      }
      chunks.push(buf)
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

/** 手动跟随 30x 的最大跳数：白名单存储域名即便被劫持，也只允许再跟 2 跳 */
const MAX_AUDIO_REDIRECTS = 2

/** 私网/环回/IPv6 字面量主机：白名单后缀本已排除，这里再兜一层防十进制/IPv6 写法 */
function isPrivateAudioHostLiteral(host) {
  if (host === 'localhost' || host === '::1' || host.endsWith('.localhost')) return true
  if (host.includes(':')) return true // IPv6 字面量一律拒
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host)
  if (!m) return false
  const a = Number(m[1])
  const b = Number(m[2])
  return a === 127 || a === 10 || a === 0 || a >= 224 ||
    (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) ||
    (a === 169 && b === 254) || (a === 100 && b >= 64 && b <= 127)
}

function isAllowedAudioUrl(raw) {
  let u
  try {
    u = new URL(raw)
  } catch {
    return false
  }
  // 强制 https；拒绝 URL 内嵌凭证，避免 userinfo 混淆真实主机
  if (u.protocol !== 'https:' || u.username || u.password) return false
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '')
  // 显式拒绝私网字面量，再校验主机必须命中存储白名单（含子域）
  if (isPrivateAudioHostLiteral(host)) return false
  return AUDIO_URL_HOSTS.some((h) => host === h || host.endsWith('.' + h))
}

function audioFormatFromMime(mime) {
  const m = String(mime || '').toLowerCase()
  if (m.includes('wav')) return 'wav'
  if (m.includes('flac')) return 'flac'
  if (m.includes('ogg') || m.includes('opus')) return 'ogg'
  if (m.includes('mp4') || m.includes('m4a') || m.includes('aac')) return 'm4a'
  return 'mp3'
}

/**
 * 下载音频转 base64 data。
 * SSRF 防护：redirect:'manual' 下 fetch 不自动跟随 30x；入口 URL 与每跳 Location
 * 都逐跳重新过 isAllowedAudioUrl（强制 https + 白名单主机 + 拒绝私网），防止白名单域名
 * （myqcloud.com / tcb.qcloud.la）302 到内网地址；最多跟 2 跳，超限即拒。
 */
async function fetchAsDataUrl(url, signal = AbortSignal.timeout(AUDIO_FETCH_TIMEOUT_MS), maxBytes = MAX_AUDIO_FETCH_BYTES) {
  let current = url
  for (let hop = 0; hop <= MAX_AUDIO_REDIRECTS; hop++) {
    // 循环开头复核：入口 URL 与上一跳的 Location 都在此逐跳校验
    if (!isAllowedAudioUrl(current)) throw new Error('audio url not allowed')
    const resp = await fetch(current, { redirect: 'manual', signal })
    const loc = resp.headers.get('Location')
    if (resp.status >= 300 && resp.status < 400 && loc) {
      if (hop === MAX_AUDIO_REDIRECTS) throw new Error('audio redirect too many hops')
      current = new URL(loc, current).href
      continue
    }
    if (!resp.ok) throw new Error('media fetch failed (' + resp.status + ')')
    const declared = Number(resp.headers.get('content-length') || 0)
    if (declared > maxBytes) throw new Error('audio too large')
    const buf = Buffer.from(await resp.arrayBuffer())
    if (buf.length > maxBytes) throw new Error('audio too large')
    const mime = (resp.headers.get('content-type') || 'audio/mpeg').split(';')[0].trim()
    return { data: 'data:' + mime + ';base64,' + buf.toString('base64'), mime }
  }
  throw new Error('audio redirect too many hops')
}

/**
 * 把 messages 里 input_audio.url 物化为 base64 data。
 * 只处理 URL 形式；已内联的 data 原样保留（兼容旧客户端）。
 */
async function materializeAudioUrls(messages) {
  const targets = []
  const walk = (node) => {
    if (!node || typeof node !== 'object') return
    if (Array.isArray(node)) {
      for (const item of node) walk(item)
      return
    }
    if (node.type === 'input_audio' && node.input_audio && typeof node.input_audio === 'object') {
      const a = node.input_audio
      if (typeof a.url === 'string' && a.url && !a.data) targets.push(a)
    }
    for (const v of Object.values(node)) walk(v)
  }
  walk(messages)
  if (targets.length === 0) return 0
  await Promise.all(
    targets.map(async (a) => {
      if (!isAllowedAudioUrl(a.url)) throw new Error('audio url not allowed')
      const { data, mime } = await fetchAsDataUrl(a.url)
      a.data = data
      if (!a.format) a.format = audioFormatFromMime(mime)
      delete a.url
    }),
  )
  return targets.length
}

/** 把关键帧的存储地址换成内联图片；返回 { inlined, failed }，从不抛错 */
async function materializeImageUrls(messages) {
  const targets = messages
    .flatMap((m) => (Array.isArray(m?.content) ? m.content : []))
    .filter((p) => p?.type === 'image_url' && isAllowedAudioUrl(p.image_url?.url))
    .map((p) => p.image_url)
  if (!targets.length) return { inlined: 0, failed: 0 }
  const signal = AbortSignal.timeout(IMAGE_FETCH_TIMEOUT_MS)
  const load = async (image) => {
    const { data, mime } = await fetchAsDataUrl(image.url, signal, MAX_IMAGE_FETCH_BYTES)
    if (!mime.startsWith('image/')) throw new Error('not an image')
    image.url = data
  }
  const done = await Promise.allSettled(targets.map((image) => load(image).catch(() => load(image))))
  const failed = done.filter((r) => r.status === 'rejected').length
  return { inlined: targets.length - failed, failed }
}

/** 上游错误正文写进日志前脱敏：去掉密钥、网址（含用户标识）与内联素材，限长 */
function redactUpstreamError(text) {
  return String(text || '')
    .split(LLM_API_KEY || '\0').join('[key]')
    .replace(/\b(?:sk|tp)-[\w-]+/gi, '[key]')
    .replace(/Bearer\s+\S+/gi, '[key]')
    .replace(/data:[^\s"']+/gi, '[data]')
    .replace(/https?:\/\/[^\s"'<>]+/gi, '[url]')
    .slice(0, 300)
}

const server = http.createServer(async (req, res) => {
  const startedAt = Date.now()
  const origin = req.headers['origin'] || null
  const traceId = sanitizeTraceId(req.headers['x-ulink-trace-id']) || crypto.randomUUID()
  // 全链路 trace：所有响应（含 OPTIONS/错误/流式）都回带，便于客户端与日志按 trace_id 对齐
  const cors = { ...buildCorsHeaders(origin, ALLOWED_ORIGINS), 'X-Ulink-Trace-Id': traceId }

  // 本次请求的计费上下文：ref/period 提前到 reserve 之前生成，所有出口共用
  const ref = makeRef()
  // ⚠️ 影子计量必须用独立 ref：record_usage 插入的行同样是 kind='reserve'，
  // 若与两段式预扣共用 ref，settle_quota 的「按 ref 取最新 reserve 行」会命中
  // ai.requests / ai.chars 的影子行而非 ai.tokens 预扣行，导致冲正到错误账目。
  const usageRef = ref + ':usage'
  // token 账期：预扣成功后取 reserve_quota 返回的 period（账号时区自然月）；未预扣时回落北京时间
  let period = shanghaiPeriod()
  let uid = null
  let db = null
  let settled = false
  let reserved = false          // 两段式预扣是否已完成（决定断连时是否需结算）
  let chargeId = null           // 本请求所属的扣费登记（失败出口据此退还，见 release_ai_turn）
  let chargeKind = null         // 本请求的归类（主提问 / 续轮 / 辅助），退还时把对应名额一并还回
  let isTrial = false           // 本次请求按免费试用计（跳过每日次数与 token 预扣）
  const turnId = sanitizeTurnId(req.headers['x-ulink-turn-id'])
  let connectionClosed = false  // 客户端连接是否已关闭（长 await 后据此尽早收口）
  let inChars = 0
  let hasMedia = false
  let meter = null              // 输出计量（真实 token 数 / 已收到的文字），开始转发上游响应时创建
  let upstreamStarted = false   // 是否已向上游发出请求（没发出就断开：不计 token）
  let clientAborted = false     // 客户端主动断开（响应尚未正常结束）
  let stage = '验证登录'         // 进行到哪一步、最近一次告警的原因：没成功时记到后台「报错」
  let failKind = null
  let upstreamStatus = null

  /** 结构化单行 JSON 日志：恒定带 trace_id/uid/event/elapsedMs/status/tokens/errorKind */
  function logEvent(level, event, fields) {
    try {
      const f = fields || {}
      if (level !== 'info' && f.errorKind && !settled) failKind = f.errorKind
      const line = JSON.stringify({
        ts: new Date().toISOString(),
        level,
        service: 'ai-chat',
        trace_id: traceId,
        uid,
        event,
        ref,
        elapsedMs: Date.now() - startedAt,
        status: f.status ?? res.statusCode ?? null,
        tokens: f.tokens ?? null,
        errorKind: f.errorKind ?? null,
        ...f,
      })
      const emit = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log
      emit(line)
    } catch (_) {
      // 日志失败绝不影响响应
    }
  }

  /**
   * 幂等收口：请求从**任何**出口结束都只执行一次（settled 去重）。
   * finish 与 close 在流式响应里都会触发，二者可能都来，靠 settled 保证只结算一次。
   * 影子计量（失败/拒绝/断连也记 ai.requests）+ settle_quota 结算都在此收口；
   * 任何 RPC 失败都只经 logEvent('warn') 输出（底层 console.warn），不影响已发/将发的响应。
   */
  async function finalize(event, extra) {
    if (settled) return
    settled = true
    const e = extra || {}
    const outChars = meter ? meter.textChars : 0
    const actualTokens = settledTokens(meter, inChars, hasMedia)
    // 退还次数：服务端原因的失败（上游 5xx/超时、音频物化失败等）退；用户自己断开时没收到内容才退。
    // 同一次提问可能有多个请求共用一次扣费：库内记着还有几个没失败，全部失败才真正退还。
    const effectiveStatus = typeof e.status === 'number' ? e.status : res.statusCode
    // 先发出、收口末尾再等：不拖慢退还次数与结算
    const failureLogged = uid && db
      ? recordFailure(db, uid, {
        stage, errorKind: failKind || e.errorKind || null, status: effectiveStatus, upstreamStatus, clientAborted, outChars, elapsedMs: Date.now() - startedAt,
      })
      : null
    if (chargeId && shouldReleaseCharge(clientAborted, outChars, effectiveStatus) && uid && db) {
      const id = chargeId
      chargeId = null
      try {
        const released = await db.rpc('release_ai_turn', { p_uid: uid, p_charge_id: id, p_kind: chargeKind })
        logEvent(released.error ? 'warn' : 'info', 'turn_release', {
          status: effectiveStatus,
          clientAborted,
          refunded: released.data === true,
          errorKind: released.error ? 'refund_failed' : null,
        })
      } catch (err) {
        logEvent('warn', 'turn_release_exception', { error: String((err && err.message) || err) })
      }
    }
    // 计量补齐：所有出口都记 ai.requests / ai.chars（不再只在 finish && uid 时记）
    if (uid && db) {
      // 独立 ref：与两段式预扣的 kind='reserve' 行隔离开，避免 settle_quota 取错行
      void recordUsage(db, uid, 'ai.requests', 1, usageRef, period)
      void recordUsage(db, uid, 'ai.chars', inChars + outChars, usageRef, period)
    }
    // 两段式结算：对 enforce 且已验签的请求无条件调 settle_quota（不再判断 reserve 是否成功）。
    // SQL 按 ref 幂等（同 ref 只结算一次），且无 reserve 行时直接 no-op，
    // 故 guard/限流/reserve 拒绝等「预扣前」出口也可安全调用；匿名/未验签出口无预扣，不触发。
    // 尽量 await 而非 void fire-and-forget：SCF 可能在响应发出后冻结实例，
    // 未 await 的结算 RPC 会丢失，预扣就永远不冲正。
    if (BILLING_MODE === 'enforce' && uid && db) {
      // 服务端原因失败（上游非 2xx / 超时 / 内部错误）且一个字节都没吐给用户：按 0 结算。
      // 旧实现照样按 inChars/2 扣 token —— 与同一出口「退还每日 / 试用次数」的口径自相矛盾，
      // 上游 502 一次就白扣一整段上下文（长对话可达数万 token）。客户端主动断连仍按实际计（上游已开工）。
      const serverFailedNoOutput = !clientAborted && effectiveStatus >= 500 && outChars === 0
      const settleTokens = serverFailedNoOutput || !upstreamStarted ? 0 : actualTokens
      const ok = await settleQuota(db, ref, settleTokens, period)
      logEvent(ok ? 'info' : 'warn', 'settle_quota', {
        status: res.statusCode,
        tokens: settleTokens,
        errorKind: ok ? null : 'settle_failed',
      })
    }
    logEvent('info', event || 'finish', {
      status: e.status ?? res.statusCode ?? null,
      tokens: actualTokens,
      errorKind: e.errorKind ?? null,
      ...e,
    })
    await failureLogged
  }

  // 上游取消链路：客户端断连即 abort 上游，不再空耗配额
  const upstreamAbort = new AbortController()
  res.on('finish', () => finalize('finish'))

  /** 长 await 后统一检查：连接已关则尽早收口，避免断连后继续预扣或空耗上游 */
  async function bailIfDisconnected(event) {
    if (!connectionClosed && !res.destroyed) return false
    // 已预扣则 finalize 结算冲正；未预扣时 settle_quota 无 reserve 行直接 no-op
    await finalize(event || 'close', { errorKind: 'client_disconnect', status: res.statusCode })
    return true
  }

  res.on('close', () => {
    connectionClosed = true
    // 断连（响应尚未正常结束）即 abort 上游：不再以 res.headersSent 为前提，
    // 客户端可能在发响应头之前的长 await 阶段就断开，旧的 headersSent 门槛会漏 abort 空耗配额。
    if (!res.writableEnded) {
      clientAborted = true
      upstreamAbort.abort()
      logEvent('warn', 'client_disconnect', { errorKind: 'client_disconnect', status: res.statusCode })
    }
    // ⚠️ 预扣前（reserved=false）不在此永久 finalize：否则 settled 被提前置位，
    // 后续 reserve 成功后的 settle 会被幂等去重跳过 → 预扣永不结算。
    // 预扣前断连由各长 await 后的 bailIfDisconnected() 收口；预扣后则在此立即结算兜底。
    if (reserved) finalize('close', { errorKind: 'client_disconnect', status: res.statusCode })
  })
  // 客户端连接自身出错同样不得变成未捕获异常
  res.on('error', (e) => {
    logEvent('error', 'response_stream_error', { errorKind: 'response_error', error: String((e && e.message) || e) })
    connectionClosed = true
    if (!res.writableEnded) clientAborted = true
    upstreamAbort.abort()
    // 同 close：预扣前不永久收口，避免挡住后续预扣的结算
    if (reserved) finalize('response_error', { errorKind: 'response_error', status: res.statusCode })
  })

  if (req.method === 'OPTIONS') {
    res.writeHead(isOriginAllowed(origin, ALLOWED_ORIGINS) ? 200 : 403, cors)
    res.end()
    return
  }
  // 只接受 POST：GET/PUT 等原先会一路走完验签、限流、全局日预算（白扣一次预算）才被 guard 拒绝
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method_not_allowed' }, { ...cors, Allow: 'POST, OPTIONS' })
    return
  }
  // POST：带 Origin 但不在白名单 → 403（无 Origin 的非浏览器直调不拦截，避免误伤）。
  // ALLOWED_ORIGINS 未注入时已回落到内置主站列表，不再「空配置 = 放行任意 Origin」。
  if (origin && !isOriginAllowed(origin, ALLOWED_ORIGINS)) {
    logEvent('warn', 'origin_rejected', { status: 403, errorKind: 'origin_not_allowed' })
    sendJson(res, 403, { error: 'Origin not allowed' }, cors)
    return
  }
  if (!ENV_ID || !API_KEY) {
    sendJson(res, 500, { error: 'not_configured' }, cors)
    return
  }

  /**
   * 流式响应错误收口（唯一出口）。
   * pipe 上的 'error' 若无人监听会变成未捕获异常，直接把进程打挂 / 销毁 socket，
   * 浏览器只能读到被掐断的响应体（Chromium 报 TypeError: network error，用户侧就是
   * 「检索失败 (network error)」）。已发响应头时补一帧可识别的 SSE 错误帧再正常结束，
   * 前端据此提示「生成中断」并保留已生成内容。
   */
  let streamErrorSent = false
  /** 错误归因：区分「客户端主动取消」「上游超时」「上游流异常」，便于日志直读定位 */
  function classifyStreamError(err) {
    if (upstreamAbort.signal.aborted) return 'aborted_by_client'
    const name = err && err.name
    const message = String((err && err.message) || err || '')
    if (name === 'TimeoutError' || /timed? ?out|timeout/i.test(message)) return 'upstream_timeout'
    return 'upstream_stream_error'
  }
  function handleStreamError(err, alreadyLogged) {
    if (streamErrorSent) return
    streamErrorSent = true
    const kind = classifyStreamError(err)
    if (!alreadyLogged) {
      if (kind === 'aborted_by_client') {
        logEvent('warn', 'stream_aborted', { status: res.statusCode, errorKind: 'aborted_by_client' })
      } else if (kind === 'upstream_timeout') {
        logEvent('error', 'upstream_timeout', { status: 504, errorKind: 'upstream_timeout' })
      } else {
        logEvent('error', 'upstream_stream_error', { status: 502, errorKind: 'upstream_stream_error', error: String((err && err.message) || err) })
      }
    }
    // 流中断也是结算出口：幂等 finalize（不改变下面的错误帧写入逻辑）
    finalize('stream_error', { status: kind === 'upstream_timeout' ? 504 : 502, errorKind: kind })
    // 客户端已断开（cancel/导航离开）时无需也不应回写，更不能写已销毁的 socket
    if (res.destroyed || res.writableEnded) return
    try {
      if (!res.headersSent) {
        sendJson(res, kind === 'upstream_timeout' ? 504 : 502, { error: 'AI 服务流式响应中断，请稍后重试' }, cors)
        return
      }
      res.write('data: ' + JSON.stringify({ error: 'stream_interrupted' }) + '\n\n')
      res.end()
    } catch (e) {
      logEvent('error', 'error_frame_write_failed', { errorKind: 'write_failed', error: String((e && e.message) || e) })
      res.destroy()
    }
  }

  try {
    if (!LLM_API_KEY) {
      sendJson(res, 503, { error: 'AI 服务未配置（服务端缺少 LLM_API_KEY）' }, cors)
      return
    }

    // 用户身份：能验签就按 uid 计量；未带 token 才走匿名 IP 限流。
    // 2026-11-14 审计 #7：带 Bearer 但验签失败原先静默降级匿名，导致已登录用户
    // 主动带坏 token 即可跳过每日次数/预扣/结算白嫖 AI。现在一律 401。
    const authHeader = req.headers.authorization
    const hasBearer = typeof authHeader === 'string' && /^Bearer\s+\S+/i.test(authHeader)
    const auth = hasBearer ? await verifyCbToken(authHeader, { envId: ENV_ID }).catch(() => null) : null
    if (hasBearer && !(auth && auth.ok)) {
      sendJson(res, 401, { error: 'invalid_token', message: '登录态已失效，请重新登录' }, cors)
      return
    }
    uid = auth && auth.ok ? auth.uid : null
    // AI 只对登录用户开放（2026-12-01 决策）：匿名请求在任何计数 / 读请求体之前就拒绝，
    // 不再占用匿名 IP 桶与匿名全局桶（下面的匿名分支随之不可达，保留仅作纵深防御）
    if (!uid) {
      logEvent('warn', 'login_required', { status: 401, errorKind: 'login_required' })
      sendJson(res, 401, { error: 'login_required', message: '登录后可使用 AI 功能（新用户赠送试用次数）' }, cors)
      return
    }
    db = getDb()
    stage = '检查请求频率'
    // 每个长 await 后检查连接是否已关闭：断连则尽早收口，不再继续预扣/空耗上游
    if (await bailIfDisconnected()) return

    // 限流 fail-closed：转发计费通道宁可暂时不可用，也不无限放行。
    // 匿名请求已在入口 401（2026-12-01），这里只有登录用户，按 uid 限流（跨设备统一口径）
    const rl = await db.rpc('consume_rate_limit', {
      p_key: 'ai-chat:uid:' + uid,
      p_limit: RATE_LIMIT_PER_MIN,
      p_window_secs: 60,
    })
    if (await bailIfDisconnected()) return
    if (rl.error) {
      logEvent('error', 'rate_limit_rpc_failed', { status: 503, errorKind: 'rate_limit_rpc_failed' })
      sendJson(res, 503, { error: 'AI 服务暂时不可用，请稍后再试' }, cors)
      return
    }
    if (rl.data !== true) {
      logEvent('warn', 'rate_limit_rejected', { status: 429, errorKind: 'rate_limited' })
      sendJson(res, 429, { error: 'Rate limit exceeded' }, { ...cors, 'Retry-After': '60' })
      return
    }

    // 全局日预算：与身份无关的最后一道闸，防模型成本被刷爆
    stage = '检查当日总量'
    const budget = await consumeDailyBudget(db, 'ai-chat', DAILY_BUDGET)
    if (await bailIfDisconnected()) return
    if (budget !== 'ok') {
      logEvent(budget === 'exhausted' ? 'warn' : 'error', 'daily_budget', { status: 503, errorKind: budget === 'exhausted' ? 'budget_exhausted' : 'rate_limit_rpc_failed' })
      sendJson(res, 503, budget === 'exhausted' ? BUDGET_EXHAUSTED_BODY : { error: 'AI 服务暂时不可用，请稍后再试' }, cors)
      return
    }

    stage = '读取请求'
    let body
    try {
      body = await readJsonBody(req)
    } catch (e) {
      const tooLarge = e && e.message === 'body_too_large'
      logEvent('warn', tooLarge ? 'body_too_large' : 'invalid_json', { status: tooLarge ? 413 : 400, errorKind: tooLarge ? 'body_too_large' : 'invalid_json' })
      if (!res.destroyed) sendJson(res, tooLarge ? 413 : 400, { error: tooLarge ? 'Request body too large' : 'Invalid JSON body' }, cors)
      return
    }
    if (await bailIfDisconnected()) return
    const guard = validateChatBody(body, {
      defaultModel: LLM_MODEL,
      allowedModels: ALLOWED_MODELS,
    })
    if (!guard.ok) {
      logEvent('warn', 'guard_rejected', { status: guard.status, errorKind: guard.error })
      sendJson(res, guard.status, { error: guard.error }, cors)
      return
    }

    // 原 ai_quota_check 已移除：它只查不扣，与 reserve_quota 混用会双算额度。
    // enforce 下 token 额度拦截统一由下方 reserve_quota 承担（内部已查 resolve_entitlement）。

    // ── AI 访问权（enforce，2026-11-21）：AI 为 PRO 专属，免费用户按终身试用次数 ──
    // charge_ai_turn 在库内原子完成：同一次提问（X-Ulink-Turn-Id）已扣过则放行不再扣，但一次扣费只盖一个主提问及其续轮、辅助任务；否则免费用户扣
    // 1 次 ai.trial.total（用完 402），PRO 扣 1 次每日 / 每月次数（用完 429）。依赖迁移 20261227000001。
    // 试用请求跳过 token 预扣（成本由次数与全局日预算约束）；PRO 继续走下方 token 预扣。
    // 必须登录：次数记在账号上，匿名无法计次。RPC 故障 fail-closed。
    stage = '扣次数'
    if (BILLING_MODE === 'enforce') {
      if (!uid) {
        logEvent('warn', 'login_required', { status: 401, errorKind: 'login_required' })
        sendJson(res, 401, { error: 'login_required', message: '登录后可使用 AI 功能（新用户赠送试用次数）' }, cors)
        return
      }
      try {
        const turn = classifyTurnRequest(guard.value)
        const charge = await db.rpc('charge_ai_turn', { p_uid: uid, p_turn_id: turnId, p_kind: turn.kind, p_fp: turn.fp })
        if (charge.error) {
          logEvent('error', 'ai_access_rpc_failed', { status: 503, errorKind: 'ai_access_rpc_failed', error: String(charge.error) })
          sendJson(res, 503, { error: 'quota_unavailable', message: '额度服务暂时不可用，请稍后重试' }, cors)
          return
        }
        const a = charge.data || {}
        if (a.reason === 'banned') {
          logEvent('warn', 'account_banned', { status: 403, errorKind: 'account_banned' })
          sendJson(res, 403, { error: 'account_banned', message: '账号已被限制，暂时不能使用 AI 功能。如有疑问请在设置里提交反馈。' }, cors)
          return
        }
        if (a.ok !== true && a.tier === 'pro') {
          // scope=monthly：每月次数（PRO 主限额）用完；否则为每日防滥用上限。次数取自返回值，不写死
          const monthly = a.scope === 'monthly'
          const quotaKey = monthly ? 'ai.requests.monthly' : 'ai.requests.daily'
          const lim = Number(a.limit) || 0
          logEvent('warn', 'daily_quota_exceeded', { status: 429, errorKind: 'quota_exceeded', quota: quotaKey })
          sendJson(res, 429, {
            error: 'quota_exceeded',
            quota: quotaKey,
            limit: a.limit,
            message: monthly
              ? `本月 AI 次数已用完（每月 ${lim} 次），下月 1 日自动恢复。可在设置「会员与权益」查看用量。`
              : `今日 AI 请求次数已达单日上限（${lim} 次），明天 0 点自动恢复。`,
          }, cors)
          return
        }
        if (a.ok !== true) {
          logEvent('warn', 'ai_trial_exhausted', { status: 402, errorKind: 'ai_trial_exhausted' })
          sendJson(res, 402, {
            error: 'ai_trial_exhausted',
            limit: a.limit,
            message: 'AI 试用次数已用完，升级 PRO 即可继续使用全部 AI 功能。',
          }, cors)
          return
        }
        isTrial = a.tier === 'trial'
        chargeId = a.charge_id || null
        chargeKind = turn.kind
        if (a.daily_error) logEvent('warn', 'daily_quota_rpc_failed', { errorKind: 'quota_rpc_failed', error: a.daily_error })
        if (a.covered) logEvent('info', 'turn_covered', { turnId, kind: turn.kind })
      } catch (e) {
        logEvent('error', 'ai_access_rpc_failed', { status: 503, errorKind: 'ai_access_exception', error: String((e && e.message) || e) })
        sendJson(res, 503, { error: 'quota_unavailable', message: '额度服务暂时不可用，请稍后重试' }, cors)
        return
      }
    }
    if (await bailIfDisconnected()) return

    // ── 音频物化（URL → base64）：必须在转发上游前完成 ──
    stage = '准备图片和音频'
    try {
      const messages = guard.value.messages || []
      const [n, images] = await Promise.all([materializeAudioUrls(messages), materializeImageUrls(messages)])
      if (images.inlined || images.failed) {
        logEvent(images.failed ? 'warn' : 'info', 'images_materialized', { ...images, errorKind: images.failed ? 'image_fetch_failed' : null })
      }
      if (n > 0) logEvent('info', 'audio_materialized', { parts: n })
    } catch (e) {
      const msg = String((e && e.message) || e)
      const tooLarge = msg.includes('too large')
      logEvent('warn', 'audio_materialize_failed', { status: tooLarge ? 413 : 400, errorKind: tooLarge ? 'audio_too_large' : 'audio_unavailable', error: msg })
      sendJson(res, tooLarge ? 413 : 400, {
        error: tooLarge ? 'audio_too_large' : 'audio_unavailable',
        message: tooLarge ? '音频过大，请截短后重试' : '音频读取失败，请重新上传',
      }, cors)
      return
    }
    // 关键：断连检查必须在预扣之前，否则「预扣后永不结算」
    if (await bailIfDisconnected()) return

    // 计量口径：文本 + 媒体有上限的固定 token 等价量（不按 base64 字符数线性折算）
    inChars = approximateBillableTextLength(guard.value)
    hasMedia = (guard.value.messages || []).some((m) => Array.isArray(m?.content) && m.content.some((p) => p?.type !== 'text'))

    stage = '预扣额度'
    // ── 两段式预扣（enforce）：按「输入文本 + 4096 输出余量」估 token ──
    // ⚠️ p_metric 必须与 plans.features 的键名一致（ai.tokens.monthly）；
    // 写成 'ai.tokens' 会让 v_limit=0 → 所有登录用户在 enforce 下被 429。
    // 预扣只是并发占位，请求结束时由 finalize() 按实际输出结算冲正。
    if (BILLING_MODE === 'enforce' && uid && !isTrial) {
      const reserveAmount = Math.ceil((Math.min(inChars, 60000) + 4096) / 2)
      try {
        // p_period = null：账期由库按账号时区自然月生成（与 ai.requests.monthly 同一个重置时刻），
        // 成功后用返回的 period 做影子计量。依赖迁移 20261208000001（先迁移、后部署本函数）。
        const r = await db.rpc('reserve_quota', {
          p_uid: uid,
          p_metric: 'ai.tokens.monthly',
          p_amount: reserveAmount,
          p_period: null,
          p_ref: ref,
        })
        if (r.error) {
          // 2026-11-14 审计 #1：原先 fail-open，线上 reserve_quota 的 42703 被静默
          // 吞掉，月度 token 配额整体失效（线上账本一度 0 行）。配额系统故障必须
          // fail-closed：宁可短暂 503，也不放行无限消耗上游额度。
          logEvent('error', 'reserve_error', {
            tokens: reserveAmount, errorKind: 'reserve_rpc_failed', error: String(r.error),
          })
          sendJson(res, 503, {
            error: 'quota_unavailable',
            message: '额度服务暂时不可用，请稍后重试',
          }, cors)
          return
        } else if (r.data?.ok === false) {
          logEvent('warn', 'quota_exceeded', { status: 429, tokens: reserveAmount, errorKind: r.data.reason || 'quota_exceeded' })
          sendJson(res, 429, {
            error: 'quota_exceeded',
            // 只有 PRO 走 token 预扣（免费试用不预扣），文案不能再引导「升级 PRO」
            message: '本月 AI 额度已用完，将于下月 1 日自动恢复。',
          }, cors)
          return
        } else if (r.data?.ok !== true) {
          logEvent('error', 'reserve_error', {
            tokens: reserveAmount, errorKind: 'reserve_bad_response',
          })
          sendJson(res, 503, {
            error: 'quota_unavailable',
            message: '额度服务暂时不可用，请稍后重试',
          }, cors)
          return
        } else {
          // 预扣成功：标记 reserved，断连时 finalize 必须按 ref 结算冲正
          reserved = true
          if (typeof r.data.period === 'string' && r.data.period) period = r.data.period
          logEvent('info', 'reserve_ok', { tokens: reserveAmount })
        }
      } catch (e) {
        // 抛异常同样 fail-closed：绝不跳过月度 token 配额放行上游（且 status=503 触发 finalize 退还次数）
        logEvent('error', 'reserve_error', { tokens: reserveAmount, errorKind: 'reserve_exception', error: String((e && e.message) || e) })
        sendJson(res, 503, {
          error: 'quota_unavailable',
          message: '额度服务暂时不可用，请稍后重试',
        }, cors)
        return
      }
    }
    // 预扣之后若连接已关闭：在此结算冲正（reserved=true），避免预扣挂账
    if (await bailIfDisconnected()) return

    upstreamStarted = true
    stage = '等待模型回答'
    const upstream = await fetch(LLM_BASE_URL + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + LLM_API_KEY,
      },
      body: JSON.stringify(guard.value),
      signal: AbortSignal.any([upstreamAbort.signal, AbortSignal.timeout(Math.max(10000, UPSTREAM_TIMEOUT_MS - (Date.now() - startedAt)))]),
    })
    if (await bailIfDisconnected()) return

    if (!upstream.ok) {
      upstreamStatus = upstream.status
      // S11：不透传上游原始错误体（可能含 key 片段），只回状态码；
      // 但仍要读空 body 释放 undici 连接，否则高频 502 会耗尽连接池。
      const detail = redactUpstreamError(await upstream.text().catch(() => ''))
      logEvent('error', 'upstream_failed', { status: 502, errorKind: 'upstream_non_2xx', upstreamStatus: upstream.status, upstreamError: detail })
      // 先退还次数、冲正预扣再回应：前端收到 400 会马上用同一提问标识重发，晚退会被当成新提问再扣一次
      await finalize('upstream_failed', { status: 502, errorKind: 'upstream_non_2xx' })
      sendJson(res, 502, { error: 'AI 服务请求失败 (' + upstream.status + ')' }, cors)
      return
    }

    // SSE 流式透传（含 text/event-stream 头），前端解析逻辑零改动
    const contentType = upstream.headers.get('Content-Type') || 'text/event-stream'
    stage = '接收回答'
    meter = createChatMeter(!/application\/json/i.test(contentType))
    res.writeHead(200, {
      ...cors,
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
    })

    // 旁路计量，不改动转发内容；落账统一交给 finalize()（覆盖 finish/close/断连/流中断）
    const upstreamStream = Readable.fromWeb(upstream.body)
    upstreamStream.on('error', handleStreamError)
    if (uid) {
      const counter = new Transform({
        transform(chunk, _enc, cb) {
          meter.push(chunk)
          cb(null, chunk)
        },
        flush(cb) {
          meter.end()
          cb()
        },
      })
      counter.on('error', handleStreamError)
      upstreamStream.pipe(counter).pipe(res)
    } else {
      upstreamStream.pipe(res)
    }
  } catch (error) {
    const kind = classifyStreamError(error)
    const status = kind === 'upstream_timeout' ? 504 : kind === 'upstream_stream_error' ? 502 : 500
    if (kind === 'aborted_by_client') {
      logEvent('warn', 'request_aborted', { status, errorKind: 'aborted_by_client' })
    } else if (kind === 'upstream_timeout') {
      logEvent('error', 'upstream_timeout', { status, errorKind: 'upstream_timeout' })
    } else {
      logEvent('error', 'internal_error', { status, errorKind: kind, error: String((error && error.message) || error), cause: error?.cause?.code ?? null })
    }
    await finalize('request_error', { status, errorKind: kind })
    if (!res.headersSent) {
      sendJson(
        res,
        status,
        { error: kind === 'upstream_timeout' ? 'AI 服务响应超时，请稍后重试' : 'Internal server error' },
        cors,
      )
    } else {
      // 已发头：不能 res.destroy()（浏览器会只看到 network error），走统一错误帧收口
      handleStreamError(error, true)
    }
  }
})

const PORT = Number(process.env.PORT) || 9000
server.listen(PORT, () => {
  console.log('[ai-chat] listening on :' + PORT)
})
