import { inPrivateSpace, onLeavePrivateSpace } from '../../lib/privateSpace.js'
import { ref, computed } from 'vue'
import { useDataStore } from '../../stores/data.js'
import { debouncedSaveAppData } from '../../stores/app.js'
import { invokeCbFunction } from '../../lib/cloudbase.js'
import { getApiToken } from '../../lib/authDriver.js'
import { safeGetItem, safeSetItem, safeRemoveItem, safeJsonParse } from '../../lib/storageSafe.js'
import { fetchMyEntitlement, type MyEntitlement } from './useRedeem.js'
import type { Bookmark } from '../../types.js'
import { deadLinkResults as results } from '../../lib/deadLinkResults.js'


import {
  classifyHttpStatus,
  makeCheckResult,
  decide,
  softenByHistory,
  isPrivateOrLocalHost,
  inferPerspective,
  STALE_ALIVE_WINDOW_MS,
  type CheckResult,
  type LinkVerdict,
  type DeadLinkReason,
  type EdgeEvidence,
  type OverseasEvidence,
  type DetectionPerspective,
} from '../../lib/deadLinkDecision.js'
export { classifyHttpStatus, makeCheckResult, decide }
export type { LinkVerdict, DeadLinkReason, EdgeEvidence, DetectionPerspective }

const checking = ref(false)
const progress = ref({ done: 0, total: 0, truncated: 0 })
const lastFullCheckAt = ref(0)
/** 上次全量检测因每日上限提前停下：limit 为当日上限，left 为还没查的书签数；没碰到上限为 null */
const quotaStop = ref<{ limit: number; left: number } | null>(null)
/** 本轮收到「当日额度用完」时的上限值；与每分钟限流的 429 不同，重试没有意义 */
let _quotaLimitHit = 0

// ── 定时自动检测（D3）：模块单例状态与定时器，跨组件与单测共享同一实例 ──
const AUTO_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000 // 每周
const AUTO_CHECK_KEY = 'lv_autoDeadCheck'
const AUTO_CHECK_ENABLED_KEY = 'lv_autoDeadCheckEnabled'

const autoCheckEnabled = ref(!!safeGetItem(AUTO_CHECK_ENABLED_KEY))
const autoCheckAllowed = ref(false)
const autoScanLimit = ref(500)
let cancelDeferredCheck: (() => void) | undefined
let _autoCheckTimer: ReturnType<typeof setInterval> | null = null

// ── 死链检测历史记录（持久化到 localStorage，便于趋势分析）──
const HIST_KEY = 'lv_deadLinkHistory'
const MAX_HIST = 5

// 使用 WeakMap 避免内存泄漏，但因为需要持久化，这里用普通对象并限制大小
let _histCache: Record<string, CheckResult[]> | null = null
let _histCacheLoaded = false
/** 私密空间的检测记录含完整网址，只留在内存，离开时清掉 */
let _privateHist: Record<string, CheckResult[]> = {}
onLeavePrivateSpace(() => { _privateHist = {}; _abort?.abort() })

function _loadDeadLinkHistory(): Record<string, CheckResult[]> {
  const parsed = safeJsonParse<Record<string, unknown[]>>(safeGetItem(HIST_KEY), {})
  const out: Record<string, CheckResult[]> = {}
  // 兼容旧结构：删除含 confidence（无 verdict）的条目；history 只是缓存，丢弃安全
  for (const [id, checks] of Object.entries(parsed)) {
    if (!Array.isArray(checks)) continue
    const migrated = checks.filter((c): c is CheckResult =>
      !!c && typeof c === 'object' && 'verdict' in (c as Record<string, unknown>)
    )
    if (migrated.length) out[id] = migrated
  }
  return out
}

function _saveDeadLinkHistory(hist: Record<string, CheckResult[]>): void {
  // 只有主页那份能落盘：私密空间的记录在离开后就算才返回，也不能写
  if (hist !== _histCache) return
  safeSetItem(HIST_KEY, JSON.stringify(hist))
}

// M16：内存中的历史缓存；全量检查只 mutate 内存，结束时一次 save，避免 O(N²) 全量 stringify
function _getHistCache(): Record<string, CheckResult[]> {
  if (inPrivateSpace()) return _privateHist
  if (!_histCacheLoaded) {
    _histCache = _loadDeadLinkHistory()
    _histCacheLoaded = true
  }
  return _histCache!
}

/** 追加一次检测结果到内存缓存（不写盘）；调用方在批次结束时 flush */
function _appendDeadLinkHistory(bmId: string, result: CheckResult, persist = true, hist = _getHistCache()): void {
  if (!hist[bmId]) hist[bmId] = []
  hist[bmId].unshift(result)
  hist[bmId] = hist[bmId].slice(0, MAX_HIST)
  if (persist) _saveDeadLinkHistory(hist)
}

function _flushDeadLinkHistory(): void {
  if (_histCache) _saveDeadLinkHistory(_histCache)
}

/**
 * 最近 STALE_ALIVE_WINDOW_MS（7 天）内是否曾判定可达。
 * 用于软化「昨天还好好、今天突然判死」——这类结论最容易让用户怀疑检测本身。
 */
function _hasRecentAlive(bmId: string): boolean {
  const checks = _getHistCache()[bmId]
  if (!checks || checks.length === 0) return false
  const cutoff = Date.now() - STALE_ALIVE_WINDOW_MS
  return checks.some((c) => c.verdict === 'alive' && (c.checkedAt || 0) >= cutoff)
}

// ── 死链白名单（支持域名级与书签标记）──
const WHITELIST_KEY = 'lv_deadLinkWhitelist'

export function getDeadLinkWhitelist(): string[] {
  const raw = safeGetItem(WHITELIST_KEY)
  if (!raw) return []
  const parsed = safeJsonParse<string[]>(raw, [])
  return Array.isArray(parsed) ? parsed : []
}

export function saveDeadLinkWhitelist(list: string[]): void {
  const normalized = Array.from(
    new Set(
      list
        .map((s) => s.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, ''))
        .filter(Boolean)
    )
  )
  safeSetItem(WHITELIST_KEY, JSON.stringify(normalized))
}

export function addToDeadLinkWhitelist(domainOrUrl: string): void {
  const current = getDeadLinkWhitelist()
  const domain = domainOrUrl.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/\/.*$/, '')
  if (domain && !current.includes(domain)) {
    current.push(domain)
    saveDeadLinkWhitelist(current)
  }
}

export function removeFromDeadLinkWhitelist(domain: string): void {
  const current = getDeadLinkWhitelist()
  const normalized = domain.trim().toLowerCase()
  const updated = current.filter((d) => d.toLowerCase() !== normalized)
  saveDeadLinkWhitelist(updated)
}

export function isUrlWhitelisted(url: string, attributes?: Record<string, unknown>): boolean {
  if (attributes?.['dead-link-ignored'] || attributes?.['skip-dead-link']) {
    return true
  }
  try {
    const host = new URL(url).hostname.toLowerCase()
    const whitelist = getDeadLinkWhitelist()
    return whitelist.some((item) => host === item || host.endsWith('.' + item))
  } catch {
    return false
  }
}

/** 删除某书签的检测历史（永久删除时调用） */
function _clearDeadLinkHistory(bmId: string): void {
  const hist = _getHistCache()
  delete hist[bmId]
  _saveDeadLinkHistory(hist)
}

// 启动时加载历史到 results（便于 isDead/isBlocked computed 使用历史数据）
const _history = _getHistCache()
for (const [id, checks] of Object.entries(_history)) {
  if (checks.length > 0) results[id] = checks[0]  // 取最新一次记录覆盖 results
}

/** 书签 URL 是否指向内网/局域网主机（缺协议时按 http 补全再解析） */
export function isIntranetUrl(url: string): boolean {
  const raw = (url || '').trim()
  if (!raw) return false
  try {
    return isPrivateOrLocalHost(new URL(/^https?:\/\//i.test(raw) ? raw : 'http://' + raw).hostname)
  } catch {
    return false
  }
}

let _abort: AbortController | null = null

/** 失败重试：最多条数 / 等待窗口 / 并发 */
const RETRY_MAX = 120
const RETRY_DELAY_MS = 2000
const RETRY_CONCURRENCY = 3

// ── 检测视角（2026-12-01，P3：docs/CSP_ANTIABUSE_DESIGN.md §3.5.1）──
// 设备级设置（取决于这台设备当前的网络），只存本机 localStorage，不随账号同步、不进 ACCOUNT_SCOPED_KEYS。
// 未设置时按「大陆时区 + 中文界面」推断默认值；取代旧的直连 gstatic 推断墙内墙外。
const PERSPECTIVE_KEY = 'lv_deadLinkPerspective'

function _browserPerspective(): DetectionPerspective {
  let tz = ''
  try {
    tz = Intl.DateTimeFormat().resolvedOptions().timeZone || ''
  } catch {
    tz = ''
  }
  const lang = typeof navigator !== 'undefined' ? navigator.language || '' : ''
  return inferPerspective(tz, lang)
}

function _loadPerspective(): DetectionPerspective {
  const v = safeGetItem(PERSPECTIVE_KEY)
  return v === 'cn' || v === 'global' ? v : _browserPerspective()
}

const detectionPerspective = ref<DetectionPerspective>(_loadPerspective())
/** 用户是否手动设置过（未设置时界面显示「自动」） */
const perspectiveIsManual = ref(safeGetItem(PERSPECTIVE_KEY) === 'cn' || safeGetItem(PERSPECTIVE_KEY) === 'global')

/** 设置检测视角；传 null 恢复自动推断 */
export function setDetectionPerspective(v: DetectionPerspective | null): void {
  if (v === 'cn' || v === 'global') {
    safeSetItem(PERSPECTIVE_KEY, v)
    detectionPerspective.value = v
    perspectiveIsManual.value = true
  } else {
    safeRemoveItem(PERSPECTIVE_KEY)
    detectionPerspective.value = _browserPerspective()
    perspectiveIsManual.value = false
  }
}

// 旧版网络基线缓存键（2026-12-01 起不再使用，启动时顺手清掉）
safeRemoveItem('lv_deadLinkBaseline')

// ── 本机正面证据：<img> 加载 favicon（§3.5.2）──
// 走 img-src（本来就放行），不占 connect-src。**只采信成功**：onload 说明本机网络能连上该站点；
// onerror / 超时什么也不说明（很多站点没有 /favicon.ico），所以只能把结论往「可用」救，永远不会推向「死链」。
const FAVICON_TIMEOUT_MS = 4000

export function probeFaviconAlive(url: string, timeoutMs = FAVICON_TIMEOUT_MS): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof Image === 'undefined') {
      resolve(false)
      return
    }
    let origin = ''
    try {
      origin = new URL(url).origin
    } catch {
      resolve(false)
      return
    }
    const img = new Image()
    let done = false
    const finish = (ok: boolean) => {
      if (done) return
      done = true
      clearTimeout(timer)
      img.onload = null
      img.onerror = null
      img.src = ''
      resolve(ok)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    img.referrerPolicy = 'no-referrer'
    img.onload = () => finish(true)
    img.onerror = () => finish(false)
    img.src = `${origin}/favicon.ico`
  })
}

/** 调用 check-link 的总等待：上海探测（HEAD+GET 各 10s 上限）+ 海外复核 4.5s */
const EDGE_CALL_TIMEOUT_MS = 30_000

async function callEdgeFunction(
  url: string,
  bookmarkId?: string,
  retry429 = true,
  mode: 'manual' | 'auto' = 'manual',
): Promise<EdgeEvidence> {
  try {
    // 死链检测只对登录用户开放（2026-12-01：服务端匿名请求一律 401），未登录不发请求
    const token = await getApiToken().catch(() => null)
    if (!token) return { fetch_outcome: null, http_status: 0 }
    const ac = new AbortController()
    const timer = setTimeout(() => ac.abort(), EDGE_CALL_TIMEOUT_MS)
    let res: Awaited<ReturnType<typeof invokeCbFunction>>
    try {
      res = await invokeCbFunction('check-link', { url, bookmark_id: bookmarkId, mode }, ac.signal, { token })
    } finally {
      clearTimeout(timer)
    }
    const code = res.error?.code
    const body = res.data as { error?: unknown; limit?: unknown } | null | undefined
    if (code === '429' && body?.error === 'linkcheck_daily_exceeded') {
      _quotaLimitHit = Number(body.limit) || 1
      return { fetch_outcome: null, http_status: 0, failure: 'busy' }
    }
    // 遇到限流 429 时，退避 800ms 后自动重试 1 次，避免批量扫描瞬时打爆导致大面积未确认
    if (code === '429' && retry429) {
      await new Promise(r => setTimeout(r, 800))
      return callEdgeFunction(url, bookmarkId, false, mode)
    }
    // 调用本身失败：无 HTTP 状态码 = 网络层失败（离线 / 断网）；429 / 503 = 服务繁忙
    if (res.error && !code) return { fetch_outcome: null, http_status: 0, failure: 'network' }
    if (code === '429' || code === '503') return { fetch_outcome: null, http_status: 0, failure: 'busy' }
    const { data, error } = res
    // 安全拒绝（ssrf_reject / redirect_denied）服务端回 400，但 body 里带 evidence，
    // 所以「有 error 但也有 data」时继续解析，不要直接抛。
    if (error && !data) return { fetch_outcome: null, http_status: 0 }
    if (!data || typeof data !== 'object') return { fetch_outcome: null, http_status: 0 }
    const d = data as Record<string, unknown>
    const fo = d.fetch_outcome
    return {
      fetch_outcome:
        typeof fo === 'string' &&
        ['ok', 'timeout', 'connect_error', 'ssrf_reject', 'redirect_denied', 'dns_not_found', 'gfw_blocked'].includes(fo)
          ? (fo as EdgeEvidence['fetch_outcome'])
          : null,
      http_status: Number(d.http_status) || 0,
      overseas: parseOverseas(d.overseas),
    }
  } catch {
    return { fetch_outcome: null, http_status: 0 }
  }
}

function parseOverseas(raw: unknown): OverseasEvidence | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const outcome = o.outcome
  if (outcome !== 'alive' && outcome !== 'dead' && outcome !== 'error' && outcome !== 'timeout' && outcome !== 'unavailable') {
    return null
  }
  return {
    outcome,
    status: Number(o.status) || 0,
    ...(typeof o.reason === 'string' ? { reason: o.reason } : {}),
  }
}

/** 上海视角失败的几种 outcome：只有这时才值得等 favicon 证据 */
const EDGE_FAIL_OUTCOMES: ReadonlySet<string> = new Set(['connect_error', 'timeout', 'gfw_blocked'])

export function useDeadLinkChecker() {
  async function checkUrl(
    url: string,
    bookmarkId?: string,
    mode: 'manual' | 'auto' = 'manual',
  ): Promise<CheckResult> {
    if (isUrlWhitelisted(url)) {
      return makeCheckResult({ verdict: 'alive', finalUrl: url, reason: 'no_edge' })
    }

    // 内网/局域网地址不参与检测（P-1，见 deadLinkDecision 的 intranet 规则）：
    // https 页面无法探测 http 内网（CSP + 混合内容），服务端探测内网又是 SSRF。
    if (isIntranetUrl(url)) {
      return makeCheckResult({ verdict: 'inconclusive', reason: 'intranet' })
    }

    if (!url || !url.startsWith('http')) {
      return makeCheckResult({ verdict: 'dead' })
    }

    // 离线就不必发请求：一切结论都是「未确认」
    const online = typeof navigator === 'undefined' || navigator.onLine !== false
    const edge = online ? await callEdgeFunction(url, bookmarkId, true, mode) : { fetch_outcome: null, http_status: 0 }
    // favicon 正面证据只在上海视角失败时才值得等（其余情况它改变不了结论）
    const localAlive =
      online && edge.fetch_outcome !== null && EDGE_FAIL_OUTCOMES.has(edge.fetch_outcome)
        ? await probeFaviconAlive(url)
        : false
    const verdictResult = decide({ url, edge, localAlive, perspective: detectionPerspective.value, online })

    // 历史软化：7 天内曾可达却本次判死 → 多半是临时故障，降级为「不落标」
    if (bookmarkId && verdictResult.verdict === 'dead') {
      return softenByHistory(verdictResult, _hasRecentAlive(bookmarkId))
    }
    return verdictResult
  }

  // ── 失败项延迟重试 ──
  //
  // 一条链接测一次就定生死，会被瞬时抖动误杀：DNS 递归服务器抖动、连接被重置、
  // 服务端瞬时 5xx、网络短暂拥塞。这些与「站点已消失」完全不同，但单次探测分不开。
  //
  // 复核两类结果：
  //   ① `dead` —— 排除假死（瞬时抖动被误判成站点消失）；
  //   ② `inconclusive`（仅「没测通」类）—— **争取拿到确定结论**。
  //      「未确定」对用户毫无价值（既不展示也无从处置），而超时/连接失败
  //      往往只需再试一次就能变成明确的「活着」或「死了」。
  //
  // 不重试：`dns_not_found`（权威 NXDOMAIN，重试不会改变）、
  // `gfw`（由名单 + 双端失败共同确认）、`offline`（本机离线，重试也没用）、
  // `ssrf`（安全拒绝与站点死活无关）。
  //
  // 成本：仅对这两类重试，通常占总数 5~15%，1000 书签全量约增加 ¥0.004（重试上限另见 RETRY_MAX）。
  async function _retryTransientFailures(
    toCheck: Bookmark[],
    representativeMap: Map<string, { representative: Bookmark; others: Bookmark[] }>,
    intervalMs: number,
    mode: 'manual' | 'auto',
    signal: AbortSignal,
  ): Promise<number> {
    /** 「没测通」类原因：重试很可能给出确定结论 */
    const RETRYABLE: ReadonlySet<string> = new Set([
      'timeout',
      'connect_err',
      'no_edge',
      'edge_unknown',
      'recent_alive', // 首次判死但因历史被软化，值得再争取一次
      'no_overseas', // 境外视角下海外暂时给不出结论，复核可能拿到
    ])
    /** 与站点死活无关、重试无意义的原因 */
    const NON_RETRYABLE: ReadonlySet<string> = new Set(['offline', 'ssrf', 'intranet', 'service_busy'])

    const targets = toCheck.filter((bm) => {
      const r = results[bm.id]
      if (!r) return false
      if (r.verdict !== 'dead' && r.verdict !== 'inconclusive') return false
      if (r.reason && NON_RETRYABLE.has(r.reason)) return false
      // dead：reason 为空（Edge 明确死状态码）或属于可重试的网络类
      if (r.verdict === 'dead') return !r.reason || RETRYABLE.has(r.reason)
      // inconclusive：只复核「没测通」类
      return !r.reason || RETRYABLE.has(r.reason)
    })
    if (targets.length === 0) return 0
    // 上限保护：大面积死链（例如用户刚导入一批废站）时不能让重试把耗时翻倍
    const capped = targets.slice(0, RETRY_MAX)
    const hist = _getHistCache()

    try {
      // 稍等再测：给瞬时抖动留恢复窗口（2s 足够覆盖常见的 DNS/连接重试周期）
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
      for (let i = 0; i < capped.length; i += RETRY_CONCURRENCY) {
        if (signal.aborted) break
        const batch = capped.slice(i, i + RETRY_CONCURRENCY)
        const settled = await Promise.allSettled(batch.map((bm) => checkUrl(bm.url, bm.id, mode)))
        if (signal.aborted || hist !== _getHistCache()) break
        for (let j = 0; j < batch.length; j++) {
          const res = settled[j]
          if (res.status !== 'fulfilled') continue
          const bm = batch[j]
          const first = results[bm.id]
          const next = res.value
          // 采用规则（两条原则：尽量给确定结论；两次不一致时偏保守不误杀）
          //   · 复核给出确定结论（alive / dead / gfw）→ 采用它；
          //   · 首次判死、复核却不定 → 降级为不落标（宁可晚标，不可误杀）；
          //   · 首两次都不定 → 保持不动。
          const adopt =
            next.verdict !== 'inconclusive' ||
            (first !== undefined && first.verdict === 'dead')
          if (adopt) {
            results[bm.id] = next
            _appendDeadLinkHistory(bm.id, next, false)
            const group = representativeMap.get(bm.id)
            if (group) {
              for (const other of group.others) {
                results[other.id] = next
                _appendDeadLinkHistory(other.id, next, false)
              }
            }
          }
        }
        if (i + RETRY_CONCURRENCY < capped.length) {
          await new Promise((r) => setTimeout(r, intervalMs))
        }
      }
    } catch {
      // 重试阶段失败不影响已得到的结果（保守：保留首次结论）
    }
    return capped.length
  }

  function canAutoCheck() {
    const connection = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection
    return !inPrivateSpace() && navigator.onLine !== false && !connection?.saveData && document.visibilityState !== 'hidden'
  }

  async function checkAll(batchSize = 5, intervalMs = 200, maxCount = 0, mode: 'manual' | 'auto' = 'manual'): Promise<void> {
    if (checking.value) return
    // 私密空间的网址不自动发出去，只在用户主动检查时才发
    const schedule = _autoCheckTimer
    if (mode === 'auto' && !canAutoCheck()) return
    // 未登录不跑全量检测：服务端只服务登录用户，跑下去每条都是「未确认」（入口另有登录引导）
    if (!(await getApiToken().catch(() => null))) return
    // 等令牌期间可能已换仓、进入私密空间、退到后台或取消了巡检。
    if (mode === 'auto' && (schedule !== _autoCheckTimer || !canAutoCheck())) return
    if (checking.value) return
    const ds = useDataStore()
    // RE-11：排除软删与 ignored，避免污染回收站项
    // 内网书签不参与检测；顺手清掉旧逻辑误落的死链/被墙标（P-1 存量修复）
    _clearIntranetMarks()
    const all = ds.bookmarks.filter(
      b => !b.deletedAt && b.url && b.url.startsWith('http') && !isUrlWhitelisted(b.url, b.attributes) &&
        !isIntranetUrl(b.url)
    )
    // 规模上限：自动全量扫描的成本与书签数**成正比**（每个书签一次服务端外呼），
    // 超大书签库会让单次自动检测吃掉整个资源点套餐。
    // 手动检查不受此限（用户主动触发、有界），只有无人值守的自动扫描需要封顶。
    // 最久没查的排前面：碰到单次 / 每日上限时，下次从没查过的接着来，不会总停在同一批
    const seen = _getHistCache()
    const lastSeen = new Map(all.map((b) => [b.id, seen[b.id]?.[0]?.checkedAt || 0]))
    all.sort((a, b) => lastSeen.get(a.id)! - lastSeen.get(b.id)!)
    const truncated = maxCount > 0 && all.length > maxCount ? all.length - maxCount : 0
    const bookmarks = truncated > 0 ? all.slice(0, maxCount) : all
    if (bookmarks.length === 0) return

    checking.value = true
    quotaStop.value = null
    _quotaLimitHit = 0
    // 真正开始了才计时：离线、未登录、在私密空间等提前返回的不算，免得再等 7 天
    if (mode === 'auto') safeSetItem(AUTO_CHECK_KEY, String(Date.now()))
    progress.value = { done: 0, total: bookmarks.length, truncated }
    // 每次检测各用各的中止信号：停止后马上再开时，旧任务不能误读新任务的信号而继续跑
    const run = new AbortController()
    _abort = run
    /** 已被后开的检测取代：不再写结果，也不动检测中状态 */
    const superseded = () => _abort !== run

    Object.keys(results).forEach(k => delete results[k])

    // 全量检测不预先清标：inconclusive 维持旧标（避免抖动），由结尾 _applyDeadLinkAttributes
    //  按 verdict 重落——verdict=alive 清标，dead/gfw 刷新标，inconclusive 不动。

    // M16：全量检查期间只写内存 hist，结束 flush 一次
    const hist = _getHistCache()

    // 相同 origin 的 URL 只检测一次：提取代表 URL，结果复制给同组其他书签
    const originGroups = new Map<string, { representative: typeof bookmarks[0]; others: typeof bookmarks[0][] }>()
    const ungrouped: typeof bookmarks = []

    for (const bm of bookmarks) {
      try {
        const url = new URL(bm.url)
        const origin = url.origin.toLowerCase()
        const group = originGroups.get(origin)
        if (!group) {
          originGroups.set(origin, { representative: bm, others: [] })
        } else {
          // 选最短的 URL 作为代表（通常是根路径，检测更快更可靠）
          if (bm.url.length < group.representative.url.length) {
            group.others.push(group.representative)
            group.representative = bm
          } else {
            group.others.push(bm)
          }
        }
      } catch {
        // URL 解析失败，单独检测
        ungrouped.push(bm)
      }
    }

    // 收集所有需要检测的代表 URL
    const toCheck: typeof bookmarks = []
    const representativeMap = new Map<string, { representative: typeof bookmarks[0]; others: typeof bookmarks[0][] }>()

    for (const [, group] of originGroups) {
      toCheck.push(group.representative)
      representativeMap.set(group.representative.id, group)
    }
    toCheck.push(...ungrouped)

    // 进度显示实际书签总数，而非去重后的检测数
    const totalBookmarks = bookmarks.length
    // 累加器：缓存到当前批次为止已处理的「代表 + 其同 origin others」数量。
    // 旧实现每个 batch 完成后都从 0 重新遍历到 i+batchSize 累加 others 长度，O(n²)；
    // 大数据集（数千条）下成为检测主循环热点。改为仅累加本批新增的 others，O(n)。
    let cumulativeOthers = 0
    const processedRepCount = (count: number) => Math.min(count, toCheck.length)

    for (let i = 0; i < toCheck.length; i += batchSize) {
      if (run.signal.aborted) break

      const batch = toCheck.slice(i, i + batchSize)
      const batchResults = await Promise.allSettled(
        batch.map(b => checkUrl(b.url, b.id, mode))
      )
      // 检测途中换了空间：这批结果属于另一边，不记
      if (superseded() || hist !== _getHistCache()) break

      for (let j = 0; j < batch.length; j++) {
        const result = batchResults[j]
        if (result.status === 'fulfilled') {
          const bm = batch[j]
          // 因额度用完没查成的不记，留到下次优先查
          if (_quotaLimitHit && result.value.reason === 'service_busy') continue
          results[bm.id] = result.value
          _appendDeadLinkHistory(bm.id, result.value, false)

          // 将结果复制给同 origin 的其他书签
          const group = representativeMap.get(bm.id)
          if (group) {
            for (const other of group.others) {
              results[other.id] = result.value
              _appendDeadLinkHistory(other.id, result.value, false)
            }
          }
        }
      }

      if (_quotaLimitHit) {
        quotaStop.value = { limit: _quotaLimitHit, left: bookmarks.filter((b) => !results[b.id]).length }
        break
      }

      // 更新进度：已处理代表数 + 这些代表带的所有 others
      const repCount = processedRepCount(i + batchSize)
      for (let k = i; k < repCount; k++) {
        const group = representativeMap.get(toCheck[k].id)
        if (group) cumulativeOthers += group.others.length
      }
      progress.value.done = Math.min(repCount + cumulativeOthers, totalBookmarks)

      if (i + batchSize < toCheck.length) {
        await new Promise(r => setTimeout(r, intervalMs))
      }
    }

    if (superseded()) return
    if (hist !== _getHistCache()) {
      _flushDeadLinkHistory()
      checking.value = false
      return
    }

    // 失败项复核：把「瞬时抖动」与「真的没了」区分开
    if (!_quotaLimitHit) await _retryTransientFailures(toCheck, representativeMap, intervalMs, mode, run.signal)
    if (superseded()) return

    _flushDeadLinkHistory()
    checking.value = false
    lastFullCheckAt.value = Date.now()
    _applyDeadLinkAttributes()
    debouncedSaveAppData()
  }

  async function checkOne(bookmarkId: string): Promise<CheckResult | null> {
    const ds = useDataStore()
    const bm = ds.bookmarkMap[bookmarkId]
    if (!bm?.url) return null

    const hist = _getHistCache()
    const result = await checkUrl(bm.url, bookmarkId)
    if (hist !== _getHistCache()) return result
    results[bookmarkId] = result
    _appendDeadLinkHistory(bookmarkId, result)

    // 内网：旧逻辑可能误落过死链标，这里明确抹掉（检测结论本身仍是「不检测」）
    if (result.reason === 'intranet') {
      const cleared = _nextDeadAttrs(bm.attributes || {}, 'clear')
      if (cleared) {
        ds.updateBookmark(bookmarkId, { attributes: cleared as Bookmark['attributes'] })
        debouncedSaveAppData()
      }
      return result
    }

    // inconclusive 不落标也不抹标（保留上次状态，避免抖动）
    if (!result.persist) return result

    const mode = result.verdict === 'alive' ? 'alive' : (result.verdict === 'gfw' ? 'blocked' : 'dead')
    const next = _nextDeadAttrs(bm.attributes || {}, mode)
    if (next) {
      ds.updateBookmark(bookmarkId, { attributes: next as Bookmark['attributes'] })
      debouncedSaveAppData()
    }

    return result
  }

  function _applyDeadLinkAttributes() {
    const ds = useDataStore()
    const patches: Record<string, Record<string, unknown>> = {}
    for (const bm of ds.bookmarks) {
      if (bm.deletedAt) continue
      const r = results[bm.id]
      if (!r) continue

      const attrs = bm.attributes || {}
      // inconclusive：不落标也不抹标，保持上次状态，避免反复检测时标抖动
      if (!r.persist) continue

      const mode = r.verdict === 'alive' ? 'alive' : (r.verdict === 'gfw' ? 'blocked' : 'dead')
      const next = _nextDeadAttrs(attrs, mode)
      if (next) patches[bm.id] = next
    }
    if (Object.keys(patches).length) ds.batchPatchBookmarkAttributes(patches)
  }

  /** 清掉内网书签上的死链/被墙标（旧版直连判定在生产里必然误判，见 P-1） */
  function _clearIntranetMarks() {
    const ds = useDataStore()
    const patches: Record<string, Record<string, unknown>> = {}
    for (const bm of ds.bookmarks) {
      if (bm.deletedAt || !bm.url || !isIntranetUrl(bm.url)) continue
      const next = _nextDeadAttrs(bm.attributes || {}, 'clear')
      if (next) patches[bm.id] = next
    }
    if (Object.keys(patches).length) ds.batchPatchBookmarkAttributes(patches)
  }

  function abort() {
    _abort?.abort()
    checking.value = false
  }

  /** L12：统一构造死链/被墙 attrs，仅在有变化时返回新对象 */
  function _nextDeadAttrs(
    attrs: Record<string, unknown>,
    mode: 'clear' | 'alive' | 'blocked' | 'dead',
  ): Record<string, unknown> | null {
    const hasDead = !!attrs['dead-link']
    const hasGfw = !!attrs['gfw-blocked']
    if (mode === 'clear' || mode === 'alive') {
      if (!hasDead && !hasGfw) return null
      const rest = { ...attrs }
      delete rest['dead-link']
      delete rest['gfw-blocked']
      return rest
    }
    if (mode === 'blocked') {
      if (hasGfw && !hasDead) return null
      const rest = { ...attrs }
      delete rest['dead-link']
      rest['gfw-blocked'] = true
      return rest
    }
    // dead
    if (hasDead && !hasGfw) return null
    const rest = { ...attrs }
    delete rest['gfw-blocked']
    rest['dead-link'] = true
    return rest
  }

  function getResult(bookmarkId: string): CheckResult | null {
    return results[bookmarkId] || null
  }

  function isDead(bookmarkId: string): boolean {
    const r = results[bookmarkId]
    if (r) return r.verdict === 'dead'
    const ds = useDataStore()
    const bm = ds.bookmarkMap[bookmarkId]
    return !!(bm?.attributes && bm.attributes['dead-link'])
  }

  function isBlocked(bookmarkId: string): boolean {
    const r = results[bookmarkId]
    if (r) return r.verdict === 'gfw'
    const ds = useDataStore()
    const bm = ds.bookmarkMap[bookmarkId]
    return !!(bm?.attributes && bm.attributes['gfw-blocked'])
  }

  /** 本次检测结果为「未确认」——只有 in-session result 才会出现，不读 attributes。 */
  function isUnconfirmed(bookmarkId: string): boolean {
    const r = results[bookmarkId]
    return !!r && r.verdict === 'inconclusive'
  }

  const deadCount = computed(() => {
    const ds = useDataStore()
    let count = 0
    for (const b of ds.bookmarks) {
      if (b.deletedAt) continue
      const r = results[b.id]
      if (r) {
        if (r.verdict === 'dead') count++
      } else if (b.attributes?.['dead-link']) {
        count++
      }
    }
    return count
  })

  const blockedCount = computed(() => {
    const ds = useDataStore()
    let count = 0
    for (const b of ds.bookmarks) {
      if (b.deletedAt) continue
      const r = results[b.id]
      if (r) {
        if (r.verdict === 'gfw') count++
      } else if (b.attributes?.['gfw-blocked']) {
        count++
      }
    }
    return count
  })

  // 本轮（in-session）「未确认」计数。不进 toast——避免检测完弹"N 个未确认"噪音
  const inconclusiveCount = computed(() => {
    let count = 0
    for (const id in results) {
      if (results[id].verdict === 'inconclusive') count++
    }
    return count
  })

  const toastDeadCount = computed(() => {
    let count = 0
    for (const id in results) {
      if (results[id].verdict === 'dead') count++
    }
    return count
  })

  const toastBlockedCount = computed(() => {
    let count = 0
    for (const id in results) {
      if (results[id].verdict === 'gfw') count++
    }
    return count
  })

  /** 权益变化时刷新「是否允许自动全量检测」；已开着但失去权限则立即停掉 */
  async function refreshAutoCheckAllowed(ent?: MyEntitlement): Promise<boolean> {
    if (ent) {
      autoCheckAllowed.value = Number(ent.features['linkcheck.auto'] || 0) > 0
      const limit = Number(ent.features['linkcheck.auto.max'] || 0)
      if (limit > 0) autoScanLimit.value = limit
    } else {
      try {
        const e = await fetchMyEntitlement()
        autoCheckAllowed.value = Number(e.features['linkcheck.auto'] || 0) > 0
        const limit = Number(e.features['linkcheck.auto.max'] || 0)
        if (limit > 0) autoScanLimit.value = limit
      } catch {
        // 只是没查到，不代表失去权限：这次不放行，但不关掉用户开着的自动检测
        autoCheckAllowed.value = false
        return false
      }
    }
    if (!autoCheckAllowed.value && autoCheckEnabled.value) stopAutoCheck()
    return autoCheckAllowed.value
  }

  function _persistAutoCheck(v: boolean) {
    if (v) safeSetItem(AUTO_CHECK_ENABLED_KEY, '1')
    else safeRemoveItem(AUTO_CHECK_ENABLED_KEY)
  }

  function startAutoCheck() {
    // 无权益时拒绝启动（调用方负责提示）
    if (!autoCheckAllowed.value) return false
    autoCheckEnabled.value = true
    _persistAutoCheck(true)
    cancelDeferredCheck?.()
    if (_autoCheckTimer) clearInterval(_autoCheckTimer)
    function runIfDue() {
      cancelDeferredCheck?.()
      const last = parseInt(safeGetItem(AUTO_CHECK_KEY) || '0', 10)
      if (Date.now() - last <= AUTO_INTERVAL_MS || checking.value) return
      if (document.visibilityState === 'hidden' || navigator.onLine === false) {
        const target = navigator.onLine === false ? window : document
        const event = target === window ? 'online' : 'visibilitychange'
        target.addEventListener(event, runIfDue)
        cancelDeferredCheck = () => {
          target.removeEventListener(event, runIfDue)
          cancelDeferredCheck = undefined
        }
        return
      }
      void checkAll(5, 200, autoScanLimit.value, 'auto')
    }
    _autoCheckTimer = setInterval(runIfDue, 6 * 60 * 60 * 1000)
    runIfDue()
    return true
  }

  function stopAutoCheck() {
    cancelDeferredCheck?.()
    autoCheckEnabled.value = false
    _persistAutoCheck(false)
    if (_autoCheckTimer) { clearInterval(_autoCheckTimer); _autoCheckTimer = null }
  }

  /** 测试钩子：清空跨用例共享的模块级缓存（baseline 30s 缓存、in-flight、histCache、results、定时器） */
  function _resetDeadLinkCache() {
    cancelDeferredCheck?.()
    if (_autoCheckTimer) {
      clearInterval(_autoCheckTimer)
      _autoCheckTimer = null
    }
    autoCheckEnabled.value = !!safeGetItem(AUTO_CHECK_ENABLED_KEY)
    autoCheckAllowed.value = false
    autoScanLimit.value = 500
    detectionPerspective.value = _loadPerspective()
    perspectiveIsManual.value = safeGetItem(PERSPECTIVE_KEY) === 'cn' || safeGetItem(PERSPECTIVE_KEY) === 'global'
    _histCache = null
    _histCacheLoaded = false
    Object.keys(results).forEach(k => delete results[k])
  }

  return {
    results, checking, progress, lastFullCheckAt, quotaStop,
    checkUrl, checkAll, checkOne, abort,
    getResult, isDead, isBlocked, isUnconfirmed, deadCount, blockedCount, inconclusiveCount,
    toastDeadCount, toastBlockedCount,
    autoCheckEnabled, autoCheckAllowed, refreshAutoCheckAllowed, startAutoCheck, stopAutoCheck,
    detectionPerspective, perspectiveIsManual, setDetectionPerspective,
    getWhitelist: getDeadLinkWhitelist,
    addToWhitelist: addToDeadLinkWhitelist,
    removeFromWhitelist: removeFromDeadLinkWhitelist,
    isWhitelisted: isUrlWhitelisted,
    _resetDeadLinkCache,
  }
}
