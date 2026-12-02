/**
 * deadLinkDecision.ts — 死链判定纯函数（从 composables/domain/useDeadLinkChecker.ts 抽取）
 *
 * 融合上海证据（含海外复核）+ 本机 favicon 正面证据 + 检测视角 → LinkVerdict 的全部纯逻辑，
 * 无 fetch / store / 定时器副作用，便于单测直测与 useDeadLinkChecker.ts 瘦身
 * （TECH_DEBT A 类：探活/调度 vs 结果判定分层）。
 */

export type LinkVerdict = 'alive' | 'dead' | 'gfw' | 'inconclusive'
export type DeadLinkReason =
  | 'head_mismatch'   // 旧版：Edge 判死但本机 no-cors 仍可达（2026-12-01 起不再产出，保留类型兼容历史记录）
  | 'offline'         // 本机离线 / 调用 check-link 网络失败，不敢定
  | 'timeout'         // Edge 超时
  | 'edge_unknown'    // Edge 回 unknown HTTP
  | 'connect_err'     // Edge 连接失败
  | 'ssrf'            // Edge 安全拒绝（ssrf_reject / redirect_denied）
  | 'no_edge'         // Edge 调用失败，无远端视角
  | 'dns_not_found'   // DNS 权威查询无记录（NXDOMAIN，真死链）
  | 'gfw_blocked'     // 命中被墙/受限特征（RST/受限大站）
  | 'recent_alive'    // 历史上曾可达，本次判死 → 软化（见 softenByHistory）
  | 'intranet'        // 内网/局域网地址：浏览器与服务端都无法可靠探测，不参与检测（不落标）
  | 'service_busy'    // 服务端限流 / 繁忙（429 / 503），与站点无关（不落标、不重试）
  | 'no_overseas'     // 境外视角下上海失败、海外给不出结论（不落标）

export interface CheckResult {
  alive: boolean          // verdict === 'alive'
  status: number
  finalUrl: string
  checkedAt: number
  blocked: boolean        // verdict === 'gfw'
  verdict: LinkVerdict
  persist: boolean        // 是否落 attributes（alive/dead/gfw 落，inconclusive 不落不抹）
  reason?: DeadLinkReason
}

/** 海外复核（check-link 服务端带签名调用 ulink-probe 的结果） */
export type OverseasEvidence = {
  outcome: 'alive' | 'dead' | 'error' | 'timeout' | 'unavailable'
  status: number
  /** 如 dns_nxdomain */
  reason?: string
}

/** Edge evidence：fetch_outcome 决策依据；http_status 仅在 fetch_outcome==='ok' 有效。 */
export type EdgeEvidence = {
  fetch_outcome:
    | 'ok'
    | 'timeout'
    | 'connect_error'
    | 'ssrf_reject'
    | 'redirect_denied'
    | 'dns_not_found'
    | 'gfw_blocked'
    | null
  http_status: number
  /** 上海失败时的海外复核（未触发 / 未配置为 null） */
  overseas?: OverseasEvidence | null
  /** 调用 check-link 本身失败的类型：network（离线 / 断网）、busy（429 / 503）；成功时为空 */
  failure?: 'network' | 'busy' | null
}

/** 鉴权/限流/网关类状态：偏可活，不当死链 */
const HTTP_SOFT_ALIVE = new Set([401, 402, 403, 405, 408, 418, 425, 429, 500, 502, 503, 504])
const HTTP_DEAD = new Set([404, 410])


/**
 * 境内公认受限的海外站点后缀（用于把「被墙」与「真死链」区分开，避免误删用户数据）
 *
 * 数据来源：GreatFire top-site 测试 + vpnAlert 每日实测，2026-10 交叉核对。
 *
 * ⚠️ 筛选标准（别放宽，加错一个比漏一个危害大得多）：
 *   1. **只收明确 blocked 的**。标为 intermittent（间歇性）的一律不收 —— 例如
 *      github.com / gitlab.com / cloudflare.com / amazon.com / microsoft.com /
 *      spotify.com / wordpress.com / openai.com 都是间歇性，混进来会把
 *      正常站点偶发超时误判成「被墙」。
 *   2. **不收「网站自己拒绝中国访客」的**（Claude、Netflix 等区域限制）——
 *      它们会正常返回 403/451，已由 HTTP_SOFT_ALIVE 处理，不属于网络封锁。
 *   3. 只收大众、长期、跨运营商（电信/联通/移动/CERNET）表现一致的站点。
 *
 * 判定语义：**仅当探测本身失败**（timeout / connect_error / 无远端视角）时才查本名单。
 *   命中 → gfw（被墙，不算死链）；未命中 → inconclusive（不落标也不抹标）。
 *   因此漏一个只是「判不出」，加错一个才会「误判」，务必宁缺毋滥。
 */
const GFW_KNOWN_HOST_SUFFIXES = [
  // ── Google 全家桶（含 YouTube 及其媒体 CDN）──
  'google.com', 'google.com.hk', 'google.co.jp', 'google.co.uk',
  'googleapis.com', 'gstatic.com', 'googleusercontent.com', 'ggpht.com',
  'youtube.com', 'youtu.be', 'ytimg.com', 'googlevideo.com',
  // ── Meta ──
  'facebook.com', 'fb.com', 'fb.me', 'fbcdn.net',
  'instagram.com', 'cdninstagram.com',
  'whatsapp.com', 'whatsapp.net', 'wa.me',
  'messenger.com',
  // ── X / Twitter ──
  'twitter.com', 'x.com', 't.co', 'twimg.com',
  // ── 通讯 ──
  'telegram.org', 'telegram.me', 't.me',
  'discord.com', 'discord.gg',
  'signal.org',
  'line.me', 'line-apps.com',
  // ── 社交 / 内容 ──
  'reddit.com', 'redd.it',
  'pinterest.com', 'tumblr.com', 'quora.com', 'medium.com',
  'vk.com', 'bsky.app',
  'tiktok.com', 'tiktokv.com',
  'flickr.com', 'imgur.com', 'snapchat.com',
  // ── 视频 / 音频 ──
  'twitch.tv', 'vimeo.com', 'dailymotion.com', 'soundcloud.com',
  // ── 百科 / 存档 ──
  'wikipedia.org', 'wikimedia.org',
  'archive.org',
  // ── 新闻（仅确定封锁者）──
  'nytimes.com', 'bloomberg.com',
  'bbc.com', 'bbc.co.uk',
  'reuters.com', 'wsj.com',
  'washingtonpost.com', 'dw.com', 'aljazeera.com',
  // ── 博客 / 发布 ──
  'blogspot.com', 'wixsite.com', 'linktr.ee', 'issuu.com',
  // ── 开发者 / 云（⚠️ github.com 本身可用，绝不能加；只收 Pages 与 Workers）──
  'github.io', 'gist.github.com', 'workers.dev',
  // ── AI（openai.com 为间歇性，只收 chatgpt.com）──
  'chatgpt.com', 'copilot.microsoft.com',
  // ── 其他常用 ──
  'dropbox.com', 'box.com',
  'etsy.com', 'tradingview.com', 'roku.com',
  // ── 倡议 / 人权组织 ──
  'change.org', 'amnesty.org', 'hrw.org', 'freedomhouse.org',
]

export function isPrivateOrLocalHost(hostname: string): boolean {
  if (!hostname) return false
  let h = hostname.toLowerCase().trim()
  if (h.startsWith('[')) {
    const end = h.indexOf(']')
    if (end > 0) h = h.slice(1, end)
  } else {
    const colonCount = (h.match(/:/g) || []).length
    if (colonCount === 1) {
      h = h.split(':')[0]
    }
  }
  if (h === 'localhost' || h === '127.0.0.1' || h === '0.0.0.0' || h === '::1' || h === '::') return true
  if (h.endsWith('.local') || h.endsWith('.lan') || h.endsWith('.internal') || h.endsWith('.home.arpa') || h.endsWith('.corp') || h.endsWith('.localhost')) return true
  if (/^127\.\d+\.\d+\.\d+$/.test(h)) return true
  if (/^10\.\d+\.\d+\.\d+$/.test(h)) return true
  if (/^192\.168\.\d+\.\d+$/.test(h)) return true
  if (/^169\.254\.\d+\.\d+$/.test(h)) return true
  const m172 = h.match(/^172\.(\d+)\.\d+\.\d+$/)
  if (m172) {
    const octet = parseInt(m172[1], 10)
    if (octet >= 16 && octet <= 31) return true
  }
  if (h.startsWith('fe80:') || h.startsWith('fc') || h.startsWith('fd')) return true
  return false
}

export function isKnownGfwHost(hostname: string): boolean {
  if (!hostname) return false
  const h = hostname.toLowerCase().split(':')[0]
  return GFW_KNOWN_HOST_SUFFIXES.some(suffix => h === suffix || h.endsWith('.' + suffix))
}

/** 客户端内部 HTTP 分类（偏宁可 unknown 也不误杀）。
 *  仅在 fetch_outcome==='ok' 有响应时调用；不写库。 */
export function classifyHttpStatus(code: number): 'alive' | 'dead' | 'unknown' {
  if (code >= 200 && code < 400) return 'alive'
  if (HTTP_SOFT_ALIVE.has(code)) return 'alive'
  if (HTTP_DEAD.has(code)) return 'dead'
  return 'unknown'
}

/** 由 verdict 构造 CheckResult：alive/blocked/status/finalUrl 派生自 verdict，
 *  persist 由 verdict 决定（inconclusive 不落标）。 */
export function makeCheckResult(p: {
  verdict: LinkVerdict
  status?: number
  finalUrl?: string
  reason?: DeadLinkReason
}): CheckResult {
  const alive = p.verdict === 'alive'
  const blocked = p.verdict === 'gfw'
  const persist = p.verdict !== 'inconclusive'
  return {
    alive,
    status: p.status ?? 0,
    finalUrl: p.finalUrl ?? '',
    checkedAt: Date.now(),
    blocked,
    verdict: p.verdict,
    persist,
    reason: p.reason,
  }
}

/**
 * 检测视角（2026-12-01，P3：docs/CSP_ANTIABUSE_DESIGN.md §3.5.1）
 * - cn：境内网络（默认用于大陆时区 + 中文界面）；
 * - global：境外，或在境内开着代理。此时「上海连不上」不说明问题，以海外视角为准。
 * 设备级设置，取决于这台设备当前的网络，不随账号同步。
 */
export type DetectionPerspective = 'cn' | 'global'

/** 大陆时区（IANA 历史别名一并算上） */
const CN_TIMEZONES = new Set(['Asia/Shanghai', 'Asia/Urumqi', 'Asia/Chongqing', 'Asia/Chungking', 'Asia/Harbin', 'Asia/Kashgar', 'PRC'])

/** 默认视角推断：大陆时区 **且** 中文界面 → cn，否则 global。只是默认值，用户可手动改。 */
export function inferPerspective(timeZone: string | undefined, language: string | undefined): DetectionPerspective {
  const tz = (timeZone || '').trim()
  const lang = (language || '').trim().toLowerCase()
  return CN_TIMEZONES.has(tz) && lang.startsWith('zh') ? 'cn' : 'global'
}

/** 判定输入：所有证据都来自服务端或不占 connect-src 的 <img>，浏览器不再直连任意 URL */
export interface DecisionInput {
  url: string
  /** 上海视角（check-link），含可选的海外复核与调用失败类型 */
  edge: EdgeEvidence
  /** 本机 <img> 加载 favicon 成功（只采信成功；失败 / 未测都为 false） */
  localAlive: boolean
  perspective: DetectionPerspective
  /** 本机是否在线（navigator.onLine）；离线时一切不落标 */
  online: boolean
}

/** 判定上下文：所有信号先算好，规则只做条件判断——避免重复计算，也避免「某条分支漏判断某个条件」 */
interface DecisionContext {
  url: string
  edge: EdgeEvidence
  /** 仅在 edge.fetch_outcome === 'ok' 时有意义 */
  http: 'alive' | 'dead' | 'unknown'
  /** 上海视角失败：连接失败 / 超时 / 受限特征 */
  edgeFailed: boolean
  overseas: OverseasEvidence | null
  /** 海外可达且状态 2xx/3xx（403/5xx 是反爬或故障，不算） */
  overseasAlive: boolean
  /** 海外权威 NXDOMAIN（海外 404 不算：可能只是探针被拒，不能当站点消失） */
  overseasNx: boolean
  localAlive: boolean
  perspective: DetectionPerspective
  online: boolean
  /** 命中 GFW 已知受限名单（只在境内视角下作为降级先验） */
  isGfwHost: boolean
  isIntranet: boolean
}

interface DecisionRule {
  /** 规则标识：命中后可知是哪条规则得出的结论，便于定位与单测 */
  id: string
  when: (c: DecisionContext) => boolean
  then: (c: DecisionContext) => CheckResult
}

const EDGE_FAIL_OUTCOMES: ReadonlySet<string> = new Set(['connect_error', 'timeout', 'gfw_blocked'])

/** 上海失败时的 reason（沿用旧口径，重试与软化逻辑依赖它） */
function edgeFailReason(c: DecisionContext): DeadLinkReason {
  if (c.edge.fetch_outcome === 'timeout') return 'timeout'
  if (c.edge.fetch_outcome === 'gfw_blocked') return 'gfw_blocked'
  return 'connect_err'
}

/**
 * 死链判定规则表（**顺序即优先级**，自上而下第一条命中即返回）
 *
 * 2026-12-01 重写（P3）：浏览器不再直连任意 URL（为收窄 CSP connect-src），本机信号只剩
 * 「<img> 加载 favicon 成功」这一条正面证据；「被墙」改由两地服务端证据判定，并按检测视角取舍：
 * 海外 / 代理用户（global）以海外视角为准，不会再把他们能打开的站标成「境内无法直连」。
 * 与旧版的逐格对照见设计文档 §3.6，单测锁在 deadLinkRules.test.ts。
 *
 * 修改规则时的铁律：
 *   1. 新规则的插入位置决定其优先级，务必显式想清楚要覆盖谁；
 *   2. 每条规则的 when 必须写全前置条件（不要依赖「前面的规则已经排除了」）；
 *   3. 删除/调整规则前先看 deadLinkRules.test.ts 的决策矩阵护栏。
 */
const RULES: readonly DecisionRule[] = [
  // ── ⓪ 本机离线 / 调用失败：一切不落标 ──
  {
    id: 'client.offline',
    when: (c) => !c.online || c.edge.failure === 'network',
    then: () => makeCheckResult({ verdict: 'inconclusive', reason: 'offline' }),
  },
  // ── ① 服务繁忙（429 / 503）：不是站点的问题，不落标、不重试 ──
  {
    id: 'service.busy',
    when: (c) => c.edge.failure === 'busy',
    then: () => makeCheckResult({ verdict: 'inconclusive', reason: 'service_busy' }),
  },
  // ── ② 内网 / 局域网：不参与检测（P-1）──
  {
    id: 'intranet',
    when: (c) => c.isIntranet,
    then: () => makeCheckResult({ verdict: 'inconclusive', reason: 'intranet' }),
  },
  // ── ③ 安全拒绝：与站点死活无关 ──
  {
    id: 'edge.security_reject',
    when: (c) => c.edge.fetch_outcome === 'ssrf_reject' || c.edge.fetch_outcome === 'redirect_denied',
    then: () => makeCheckResult({ verdict: 'inconclusive', reason: 'ssrf' }),
  },
  // ── ④ 无服务端视角（未登录 / 未知错误）──
  {
    id: 'edge.none',
    when: (c) => c.edge.fetch_outcome === null,
    then: () => makeCheckResult({ verdict: 'inconclusive', reason: 'no_edge' }),
  },
  // ── ⑤ 上海权威 NXDOMAIN：确定性死链 ──
  {
    id: 'edge.dns_not_found',
    when: (c) => c.edge.fetch_outcome === 'dns_not_found',
    then: () => makeCheckResult({ verdict: 'dead', reason: 'dns_not_found' }),
  },
  // ── ⑥ 上海拿到响应：按状态码 ──
  {
    id: 'edge.ok.alive',
    when: (c) => c.edge.fetch_outcome === 'ok' && c.http === 'alive',
    then: (c) => makeCheckResult({ verdict: 'alive', status: c.edge.http_status || 200, finalUrl: c.url }),
  },
  {
    // 404 / 410：页面没了。favicon 只证明站点在、证明不了这个页面在，所以不用它救回（仍过重试与历史软化）
    id: 'edge.ok.dead',
    when: (c) => c.edge.fetch_outcome === 'ok' && c.http === 'dead',
    then: (c) => makeCheckResult({ verdict: 'dead', status: c.edge.http_status }),
  },
  {
    id: 'edge.ok.unknown',
    when: (c) => c.edge.fetch_outcome === 'ok',
    then: (c) => makeCheckResult({ verdict: 'inconclusive', status: c.edge.http_status, reason: 'edge_unknown' }),
  },
  // ── ⑦ 上海失败：本机正面证据优先（两种视角都成立：用户自己能打开）──
  {
    id: 'edge.fail.local_alive',
    when: (c) => c.edgeFailed && c.localAlive,
    then: (c) => makeCheckResult({ verdict: 'alive', finalUrl: c.url, reason: edgeFailReason(c) }),
  },
  // ── ⑧ 上海失败 + 海外能通：境外视角判活，境内视角判「境内无法直连」──
  {
    id: 'edge.fail.global.overseas_alive',
    when: (c) => c.edgeFailed && c.overseasAlive && c.perspective === 'global',
    then: (c) => makeCheckResult({ verdict: 'alive', status: c.overseas?.status || 200, finalUrl: c.url }),
  },
  {
    id: 'edge.fail.cn.overseas_alive',
    when: (c) => c.edgeFailed && c.overseasAlive && c.perspective === 'cn',
    then: (c) => makeCheckResult({ verdict: 'gfw', status: c.overseas?.status || 200, reason: 'gfw_blocked' }),
  },
  // ── ⑨ 上海失败 + 海外权威 NXDOMAIN：死链（两种视角都成立）──
  {
    id: 'edge.fail.overseas_dead',
    when: (c) => c.edgeFailed && c.overseasNx,
    then: () => makeCheckResult({ verdict: 'dead', reason: 'dns_not_found' }),
  },
  // ── ⑩ 境外视角 + 海外给不出结论：上海失败不足以判死，保守不落标 ──
  {
    id: 'edge.fail.global.unknown',
    when: (c) => c.edgeFailed && c.perspective === 'global',
    then: () => makeCheckResult({ verdict: 'inconclusive', reason: 'no_overseas' }),
  },
  // ── ⑪ 境内视角：名单降级先验 / 受限特征 → 被墙；否则判死（进重试与软化）──
  {
    id: 'edge.fail.cn.gfw',
    when: (c) => c.edgeFailed && c.perspective === 'cn' && (c.isGfwHost || c.edge.fetch_outcome === 'gfw_blocked'),
    then: () => makeCheckResult({ verdict: 'gfw', reason: 'gfw_blocked' }),
  },
  {
    id: 'edge.fail.cn.timeout',
    // 超时比连接失败更可能是瞬时问题：保持旧口径，不落标、交给重试争取确定结论
    when: (c) => c.edgeFailed && c.perspective === 'cn' && c.edge.fetch_outcome === 'timeout',
    then: () => makeCheckResult({ verdict: 'inconclusive', reason: 'timeout' }),
  },
  {
    id: 'edge.fail.cn.dead',
    when: (c) => c.edgeFailed && c.perspective === 'cn',
    then: (c) => makeCheckResult({ verdict: 'dead', reason: edgeFailReason(c) }),
  },
  // ── 兜底：未知 outcome 一律不落标（防御性）──
  {
    id: 'fallback.unresolved',
    when: () => true,
    then: () => makeCheckResult({ verdict: 'inconclusive', reason: 'no_edge' }),
  },
]

/** 规则 id 全集（供单测断言「每条规则都可达」） */
export const DECISION_RULE_IDS: readonly string[] = RULES.map((r) => r.id)

/** 判定结果 + 命中的规则 id（便于追踪「这个结论是谁给出的」） */
export function decideWithRule(input: DecisionInput): { result: CheckResult; ruleId: string } {
  let isGfwHost = false
  let isIntranet = false
  try {
    const raw = (input.url || '').trim()
    const host = new URL(/^https?:\/\//i.test(raw) ? raw : 'http://' + raw).hostname
    isGfwHost = isKnownGfwHost(host)
    isIntranet = isPrivateOrLocalHost(host)
  } catch {
    /* invalid url：按非受限站点处理 */
  }
  const edge = input.edge
  const overseas = edge.overseas ?? null
  const ctx: DecisionContext = {
    url: input.url,
    edge,
    http: edge.fetch_outcome === 'ok' ? classifyHttpStatus(edge.http_status) : 'unknown',
    edgeFailed: edge.fetch_outcome !== null && EDGE_FAIL_OUTCOMES.has(edge.fetch_outcome),
    overseas,
    overseasAlive: !!overseas && overseas.outcome === 'alive' && overseas.status >= 200 && overseas.status < 400,
    overseasNx: !!overseas && overseas.outcome === 'dead' && overseas.reason === 'dns_nxdomain',
    localAlive: input.localAlive,
    perspective: input.perspective,
    online: input.online,
    isGfwHost,
    isIntranet,
  }
  const rule = RULES.find((r) => r.when(ctx)) ?? RULES[RULES.length - 1]
  return { result: rule.then(ctx), ruleId: rule.id }
}

/**
 * 单一决策表：上海证据（含海外复核）+ 本机 favicon 正面证据 + 检测视角 → LinkVerdict。
 * 规则与优先级见上面的 `RULES`。贯穿始终的原则：
 * - 离线 / 服务繁忙一律 inconclusive，绝不落 dead/gfw；
 * - `inconclusive` 不落标也不抹标（保留上次状态，避免抖动）；
 * - 「境内无法直连（gfw）」只在境内视角下产出；境外 / 代理视角下海外可达即判活。
 */
export function decide(input: DecisionInput): CheckResult {
  return decideWithRule(input).result
}

/** 历史衰减窗口：该时间窗内曾判定过 alive，则本次「判死」只作参考、不落标 */
export const STALE_ALIVE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000

/**
 * 用历史状态软化「死链」结论（横切关注点，独立于 A/B/C 规则表）
 *
 * 要解决的场景：**昨天还好、今天突然变成死链**。用户看到这个会第一反应怀疑检测本身，
 * 比「什么都不显示」更伤信任；而实际上大多是临时故障（服务端重启、CDN 回源失败、
 * DNS 短暂异常、站点临时下线维护）。
 *
 * 规则：`dead` + 7 天内曾 `alive` → 降级为 `inconclusive`（不落标、不抹标）。
 *
 * 刻意**不软化**的两类：
 *   - `gfw`：被墙是明确的网络现象，已由「双端失败 + 名单 + 墙内网络」三重确认；
 *   - `alive`：本来就是好消息，无需处理。
 *
 * 代价：真死链会延迟到超出窗口（最长 7 天）才被标记。这个延迟是可接受的——
 *      用户点开链接就会自己发现，而误标会造成他直接删掉好数据。
 */
export function softenByHistory(result: CheckResult, recentlyAlive: boolean): CheckResult {
  if (!recentlyAlive) return result
  if (result.verdict !== 'dead') return result
  return makeCheckResult({
    verdict: 'inconclusive',
    status: result.status,
    finalUrl: result.finalUrl,
    reason: 'recent_alive',
  })
}
