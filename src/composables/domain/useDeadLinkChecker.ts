import { ref, reactive, computed } from 'vue'
import { useDataStore } from '../../stores/data.js'
import { debouncedSaveAppData } from '../../stores/app.js'
import { invokeCbFunction } from '../../lib/cloudbase.js'
import { withAbusePass } from '../../lib/abuseGate.js'
import { getApiToken } from '../../lib/authDriver.js'
import { safeGetItem, safeSetItem, safeRemoveItem, safeJsonParse } from '../../lib/storageSafe.js'
import { fetchMyEntitlement, type MyEntitlement } from './useRedeem.js'
import { NETWORK_PROBE_URLS, OVERSEAS_PROBE_URL } from '../../config/urls.js'
import { buildCfHeaders } from '../../lib/ai/cfHeaders.js'
import type { Bookmark } from '../../types.js'


import {
  classifyHttpStatus,
  makeCheckResult,
  gradeLocalNetwork,
  decide,
  softenByHistory,
  isPrivateOrLocalHost,
  STALE_ALIVE_WINDOW_MS,
  BASELINE_OFFLINE_MS,
  type CheckResult,
  type LinkVerdict,
  type DeadLinkReason,
  type EdgeEvidence,
} from '../../lib/deadLinkDecision.js'
export { classifyHttpStatus, makeCheckResult, gradeLocalNetwork, decide }
export type { LinkVerdict, DeadLinkReason, EdgeEvidence }

/** 存储在 localStorage 的基线缓存结构 */
interface StoredBaseline {
  value: number
  at: number
  ua: string
}

const BASELINE_STORAGE_KEY = 'lv_deadLinkBaseline'

/** 从 localStorage 加载基线缓存；UA 变更时视为失效 */
function loadBaselineCache(): BaselineCache | null {
  try {
    const raw = safeGetItem(BASELINE_STORAGE_KEY)
    if (!raw) return null
    const parsed = safeJsonParse<StoredBaseline | null>(raw, null)
    if (!parsed) return null
    // UA 变更视为网络环境变更，缓存失效
    if (parsed.ua !== navigator.userAgent) return null
    return { value: parsed.value, at: parsed.at }
  } catch {
    return null
  }
}




const results = reactive<Record<string, CheckResult>>({})
const checking = ref(false)
const progress = ref({ done: 0, total: 0, truncated: 0 })
const lastFullCheckAt = ref(0)

// ── 定时自动检测（D3）：模块单例状态与定时器，跨组件与单测共享同一实例 ──
const AUTO_INTERVAL_MS = 7 * 24 * 60 * 60 * 1000 // 每周
const AUTO_CHECK_KEY = 'lv_autoDeadCheck'
const AUTO_CHECK_ENABLED_KEY = 'lv_autoDeadCheckEnabled'

const autoCheckEnabled = ref(!!safeGetItem(AUTO_CHECK_ENABLED_KEY))
const autoCheckAllowed = ref(false)
const autoScanLimit = ref(500)
let _autoCheckTimer: ReturnType<typeof setInterval> | null = null

// ── 死链检测历史记录（持久化到 localStorage，便于趋势分析）──
const HIST_KEY = 'lv_deadLinkHistory'
const MAX_HIST = 5

// 使用 WeakMap 避免内存泄漏，但因为需要持久化，这里用普通对象并限制大小
let _histCache: Record<string, CheckResult[]> | null = null
let _histCacheLoaded = false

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
  safeSetItem(HIST_KEY, JSON.stringify(hist))
}

// M16：内存中的历史缓存；全量检查只 mutate 内存，结束时一次 save，避免 O(N²) 全量 stringify
function _getHistCache(): Record<string, CheckResult[]> {
  if (!_histCacheLoaded) {
    _histCache = _loadDeadLinkHistory()
    _histCacheLoaded = true
  }
  return _histCache!
}

/** 追加一次检测结果到内存缓存（不写盘）；调用方在批次结束时 flush */
function _appendDeadLinkHistory(bmId: string, result: CheckResult, persist = true): void {
  const hist = _getHistCache()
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

// 网络基线缓存，5分钟内复用（比原来 30s 更长）；in-flight 合并避免 checkAll 冷启动探针风暴
const BASELINE_PROBES = NETWORK_PROBE_URLS
const BASELINE_TTL_MS = 5 * 60 * 1000 // 5 分钟，减少重复探测
const BASELINE_PROBE_TIMEOUT_MS = 4000

interface BaselineCache {
  value: number
  at: number
}
let _baselineCache: BaselineCache | null = null
let _baselineInflight: Promise<number> | null = null

// 启动时尝试从 localStorage 恢复基线
const loadedBaseline = loadBaselineCache()
if (loadedBaseline) _baselineCache = loadedBaseline
/** no-cors 限时 fetch；成功 resolve，超时/网络失败 reject */
function fetchNoCorsWithTimeout(
  url: string,
  opts: { method?: 'GET' | 'HEAD'; timeoutMs: number; signal?: AbortSignal } = { timeoutMs: 5000 },
): Promise<Response> {
  const { method = 'GET', timeoutMs, signal } = opts
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('aborted'))
      return
    }
    const ac = new AbortController()
    const timer = setTimeout(() => {
      ac.abort()
      reject(new Error('timeout'))
    }, timeoutMs)
    const onAbort = () => {
      clearTimeout(timer)
      ac.abort()
      reject(new Error('aborted'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    fetch(url, { method, mode: 'no-cors', cache: 'no-store', signal: ac.signal })
      .then((res) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolve(res)
      })
      .catch((err) => {
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        reject(err)
      })
  })
}


/**
 * 纯境外探测点：Google 的静态资源域。境内直连必然失败（DNS 污染 + SNI 阻断），
 * 墙外（含代理）可正常返回。
 */
const OVERSEAS_ONLY_PROBE = 'https://www.gstatic.com/generate_204'
let _restrictedNetCache: { value: boolean; at: number } | null = null
let _restrictedNetInflight: Promise<boolean> | null = null

/**
 * 判断本机是否处于「受限网络」（中国大陆）。
 *
 * 存在的意义：`GFW_KNOWN_HOST_SUFFIXES` 是**地域性先验**，只在墙内成立。
 * 墙外用户把 google.com 收进书签，若此刻本机探测因代理配置/CSP/网络抖动失败，
 * 会被误判成「被墙」。所以要显式确认自己在墙内，名单才启用。
 *
 * 探测失败一律按「受限」处理（保守）——这样最坏情况是退回原有行为，
 * 不会因为探测不准而削弱墙内用户的判定能力。
 */
async function detectRestrictedNetwork(signal?: AbortSignal): Promise<boolean> {
  const now = Date.now()
  if (_restrictedNetCache && now - _restrictedNetCache.at < BASELINE_TTL_MS) {
    return _restrictedNetCache.value
  }
  if (_restrictedNetInflight) return _restrictedNetInflight
  _restrictedNetInflight = (async () => {
    let reachable = false
    try {
      await fetchNoCorsWithTimeout(OVERSEAS_ONLY_PROBE, {
        method: 'HEAD',
        timeoutMs: BASELINE_PROBE_TIMEOUT_MS,
        signal,
      })
      reachable = true
    } catch {
      reachable = false
    }
    const value = !reachable
    _restrictedNetCache = { value, at: Date.now() }
    return value
  })()
  try {
    return await _restrictedNetInflight
  } finally {
    _restrictedNetInflight = null
  }
}

/**
 * RE-10：no-cors 仅作「网络可达」弱信号，opaque 响应读不到 status，
 * 404/5xx 也会 ok=true。不得单独据此判存活。
 */
async function checkDirect(url: string, timeoutMs = 5000): Promise<{ reachable: boolean; duration: number }> {
  const start = Date.now()
  try {
    await fetchNoCorsWithTimeout(url, { method: 'GET', timeoutMs })
    return { reachable: true, duration: Date.now() - start }
  } catch {
    return { reachable: false, duration: Date.now() - start }
  }
}

/** 返回基线耗时（ms）。全探针失败时返回 BASELINE_OFFLINE_MS（>= offline 阈值，
 *  使下方 gradeLocalNetwork 判为 offline）。 */
async function measureNetworkBaseline(): Promise<number> {
  if (_baselineCache && Date.now() - _baselineCache.at < BASELINE_TTL_MS) return _baselineCache.value
  if (_baselineInflight) return _baselineInflight

  _baselineInflight = (async () => {
    const start = Date.now()
    const ac = new AbortController()
    try {
      // 不用 Promise.any（tsconfig lib 未含 ES2021）；任一探针成功即 resolve 并 abort 其余
      await new Promise<void>((resolve, reject) => {
        let pending = BASELINE_PROBES.length
        let settled = false
        for (const u of BASELINE_PROBES) {
          fetchNoCorsWithTimeout(u, {
            method: 'HEAD',
            timeoutMs: BASELINE_PROBE_TIMEOUT_MS,
            signal: ac.signal,
          }).then(() => {
            if (!settled) {
              settled = true
              ac.abort()
              resolve()
            }
          }).catch(() => {
            pending -= 1
            if (pending === 0 && !settled) reject(new Error('all probes failed'))
          })
        }
      })
    } catch {
      // 全探针失败 → 本机网络离线；返回 >= offline 阈值使 gradeLocalNetwork 判 offline
      _baselineCache = { value: BASELINE_OFFLINE_MS, at: Date.now() }
      persistBaselineCache()
      return BASELINE_OFFLINE_MS
    }
    const duration = Date.now() - start
    _baselineCache = { value: duration, at: Date.now() }
    persistBaselineCache()
    return duration
  })()

  try {
    return await _baselineInflight
  } finally {
    _baselineInflight = null
  }
}

/** 将基线缓存持久化到 localStorage，跨页面加载复用 */
function persistBaselineCache(): void {
  if (!_baselineCache) return
  const stored: StoredBaseline = {
    value: _baselineCache.value,
    at: _baselineCache.at,
    ua: navigator.userAgent,
  }
  safeSetItem(BASELINE_STORAGE_KEY, JSON.stringify(stored))
}



/**
 * 路线 A：向海外 Cloudflare Pages 边缘探活端点发送请求
 * 仅在境内 CloudBase 判定 inconclusive 存疑时发起二次复核
 */
export async function probeOverseas(
  url: string,
): Promise<{ outcome: 'alive' | 'dead' | 'timeout' | 'error'; status: number }> {
  try {
    const probeEndpoint = OVERSEAS_PROBE_URL
    // CF 跳板退役后无海外第二视角；直接返回 error，让调用方保持国内原判
    if (!probeEndpoint) return { outcome: 'error', status: 0 }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 4500)
    const res = await fetch(`${probeEndpoint}?url=${encodeURIComponent(url)}`, {
      method: 'GET',
      headers: await buildCfHeaders(),
      signal: controller.signal,
    })
    clearTimeout(timer)
    if (!res.ok) return { outcome: 'error', status: res.status }
    const data = (await res.json()) as { outcome?: string; status?: number }
    return {
      outcome: (data.outcome as 'alive' | 'dead' | 'timeout' | 'error') || 'error',
      status: Number(data.status) || 0,
    }
  } catch {
    return { outcome: 'error', status: 0 }
  }
}

async function callEdgeFunction(
  url: string,
  bookmarkId?: string,
  retry429 = true,
  mode: 'manual' | 'auto' = 'manual',
): Promise<EdgeEvidence> {
  try {
    const token = await getApiToken().catch(() => null)
    const payload = { url, bookmark_id: bookmarkId, mode }
    // 已登录按 uid 计额；未登录带匿名 PoW 通行证（服务端要求时自动解题换证，见 lib/abuseGate.ts）
    const res = token
      ? await invokeCbFunction('check-link', payload, undefined, { token })
      : await withAbusePass('check-link', (headers) =>
        invokeCbFunction('check-link', payload, undefined, { headers }),
      )
    // 遇到限流 429 时，退避 800ms 后自动重试 1 次，避免批量扫描瞬时打爆导致大面积未确认
    if (res.error?.code === '429' && retry429) {
      await new Promise(r => setTimeout(r, 800))
      return callEdgeFunction(url, bookmarkId, false, mode)
    }
    const { data, error } = res
    // 安全拒绝（ssrf_reject / redirect_denied）服务端回 400，但 body 里带 evidence，
    // 所以「有 error 但也有 data」时继续解析，不要直接抛。
    if (error && !data) throw error
    if (!data || typeof data !== 'object') return { fetch_outcome: null, http_status: 0 }
    const fo = (data as Record<string, unknown>).fetch_outcome
    return {
      fetch_outcome:
        typeof fo === 'string' &&
        ['ok', 'timeout', 'connect_error', 'ssrf_reject', 'redirect_denied', 'dns_not_found', 'gfw_blocked'].includes(fo)
          ? (fo as EdgeEvidence['fetch_outcome'])
          : null,
      http_status: Number((data as Record<string, unknown>).http_status) || 0,
    }
  } catch {
    return { fetch_outcome: null, http_status: 0 }
  }
}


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

    // 基线 / 直连 / Edge 互不依赖，三者并行以降低 wall-clock
    // 国内慢网/gstatic 抖动不再整批跳过，始终走 Edge
    const [baselineMs, direct, edgeResult] = await Promise.all([
      measureNetworkBaseline(),
      checkDirect(url, 4000),
      callEdgeFunction(url, bookmarkId, true, mode),
    ])

    const localGrade = gradeLocalNetwork(baselineMs)
    // 名单纯属地域性先验：墙外用户不启用（详见 deadLinkDecision.decide 的注释）
    const restrictedNetwork = await detectRestrictedNetwork()
    let verdictResult = decide(edgeResult, direct, localGrade, url, restrictedNetwork)

    // ── 路线 A：海外轻量探针存疑复核（Second Opinion）──
    // 当且仅当国内 CloudBase 上海机房判定为 inconclusive（未确认），且本机未全面离线时：
    // 由海外 Cloudflare 边缘自由节点做一次复测，精准终结未确认：
    // - 海外可达 (alive) + 国内不可达 = 100% 确认「被墙 (gfw)」！
    // - 海外明确不可达 (dead) = 100% 确认「死链 (dead)」！
    const shouldProbeOverseas =
      localGrade !== 'offline' &&
      (verdictResult.verdict === 'inconclusive' ||
        (verdictResult.verdict === 'dead' &&
          (verdictResult.reason === 'connect_err' || verdictResult.reason === 'timeout')))

    if (shouldProbeOverseas) {
      const overseas = await probeOverseas(url)
      // 只有明确 2xx/3xx 才证明海外可达；403/429/5xx 是反爬或临时故障，不能改判被墙
      const overseasAlive = overseas.outcome === 'alive' &&
        overseas.status >= 200 && overseas.status < 400
      if (overseasAlive) {
        verdictResult = makeCheckResult({
          verdict: 'gfw',
          status: overseas.status || 200,
          reason: 'gfw_blocked',
        })
      }
      // 海外 404/410 不等于权威 NXDOMAIN：旧逻辑复用 dns_not_found 会让
      // _retryTransientFailures 永久跳过复核。此处保持国内原判，不改判。
    }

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
    mode: 'manual' | 'auto' = 'manual',
  ): Promise<number> {
    /** 「没测通」类原因：重试很可能给出确定结论 */
    const RETRYABLE: ReadonlySet<string> = new Set([
      'timeout',
      'connect_err',
      'no_edge',
      'edge_unknown',
      'recent_alive', // 首次判死但因历史被软化，值得再争取一次
      'head_mismatch', // 两端信号冲突，复核可能收敛
    ])
    /** 与站点死活无关、重试无意义的原因 */
    const NON_RETRYABLE: ReadonlySet<string> = new Set(['offline', 'ssrf', 'intranet'])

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

    try {
      // 稍等再测：给瞬时抖动留恢复窗口（2s 足够覆盖常见的 DNS/连接重试周期）
      await new Promise((r) => setTimeout(r, RETRY_DELAY_MS))
      for (let i = 0; i < capped.length; i += RETRY_CONCURRENCY) {
        if (_abort?.signal.aborted) break
        const batch = capped.slice(i, i + RETRY_CONCURRENCY)
        const settled = await Promise.allSettled(batch.map((bm) => checkUrl(bm.url, bm.id, mode)))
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

  async function checkAll(batchSize = 5, intervalMs = 200, maxCount = 0, mode: 'manual' | 'auto' = 'manual'): Promise<void> {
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
    const truncated = maxCount > 0 && all.length > maxCount ? all.length - maxCount : 0
    const bookmarks = truncated > 0 ? all.slice(0, maxCount) : all
    if (bookmarks.length === 0) return

    checking.value = true
    progress.value = { done: 0, total: bookmarks.length, truncated }
    _abort = new AbortController()

    Object.keys(results).forEach(k => delete results[k])

    // 全量检测不预先清标：inconclusive 维持旧标（避免抖动），由结尾 _applyDeadLinkAttributes
    //  按 verdict 重落——verdict=alive 清标，dead/gfw 刷新标，inconclusive 不动。

    // M16：全量检查期间只写内存 hist，结束 flush 一次
    _getHistCache()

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
      if (_abort.signal.aborted) break

      const batch = toCheck.slice(i, i + batchSize)
      const batchResults = await Promise.allSettled(
        batch.map(b => checkUrl(b.url, b.id, mode))
      )

      for (let j = 0; j < batch.length; j++) {
        const result = batchResults[j]
        if (result.status === 'fulfilled') {
          const bm = batch[j]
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

    // 失败项复核：把「瞬时抖动」与「真的没了」区分开
    await _retryTransientFailures(toCheck, representativeMap, intervalMs, mode)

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

    const result = await checkUrl(bm.url, bookmarkId)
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
        autoCheckAllowed.value = false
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
    // 检查是否已到检测时间
    const last = parseInt(safeGetItem(AUTO_CHECK_KEY) || '0', 10)
    if (Date.now() - last > AUTO_INTERVAL_MS && !checking.value) {
      checkAll(5, 200, autoScanLimit.value, 'auto')
      // DLC-4：只在检测实际运行时更新时间戳。旧实现无条件更新——跳过本次检测时
      // 仍刷时间戳，导致「启动即检测」意图被破坏（需再等 7 天才触发）。
      safeSetItem(AUTO_CHECK_KEY, String(Date.now()))
    }
    // 启动定时循环（每 6 小时检查一次）
    if (_autoCheckTimer) clearInterval(_autoCheckTimer)
    _autoCheckTimer = setInterval(() => {
      const last2 = parseInt(safeGetItem(AUTO_CHECK_KEY) || '0', 10)
      if (Date.now() - last2 > AUTO_INTERVAL_MS && !checking.value) {
        checkAll(5, 200, autoScanLimit.value, 'auto')
        safeSetItem(AUTO_CHECK_KEY, String(Date.now()))
      }
    }, 6 * 60 * 60 * 1000)

    return true
  }

  function stopAutoCheck() {
    autoCheckEnabled.value = false
    _persistAutoCheck(false)
    if (_autoCheckTimer) { clearInterval(_autoCheckTimer); _autoCheckTimer = null }
  }

  /** 测试钩子：清空跨用例共享的模块级缓存（baseline 30s 缓存、in-flight、histCache、results、定时器） */
  function _resetDeadLinkCache() {
    if (_autoCheckTimer) {
      clearInterval(_autoCheckTimer)
      _autoCheckTimer = null
    }
    autoCheckEnabled.value = !!safeGetItem(AUTO_CHECK_ENABLED_KEY)
    autoCheckAllowed.value = false
    autoScanLimit.value = 500
    _baselineCache = null
    _baselineInflight = null
    _restrictedNetCache = null
    _restrictedNetInflight = null
    _histCache = null
    _histCacheLoaded = false
    Object.keys(results).forEach(k => delete results[k])
    // 清除持久化的基线缓存
    safeRemoveItem(BASELINE_STORAGE_KEY)
  }

  return {
    results, checking, progress, lastFullCheckAt,
    checkUrl, checkAll, checkOne, abort,
    getResult, isDead, isBlocked, isUnconfirmed, deadCount, blockedCount, inconclusiveCount,
    toastDeadCount, toastBlockedCount,
    autoCheckEnabled, autoCheckAllowed, refreshAutoCheckAllowed, startAutoCheck, stopAutoCheck,
    getWhitelist: getDeadLinkWhitelist,
    addToWhitelist: addToDeadLinkWhitelist,
    removeFromWhitelist: removeFromDeadLinkWhitelist,
    isWhitelisted: isUrlWhitelisted,
    _resetDeadLinkCache,
  }
}
