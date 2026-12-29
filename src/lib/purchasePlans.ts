/**
 * purchasePlans.ts — 收银台套餐卡片的纯计算模型（自 PurchaseModal.vue 拆出）
 *
 * 只做「plans 表行 → 展示卡片」的推导：套餐名、划线被比较价、立省、折合月价、徽标、权益清单、
 * 周期筛选、默认选中、对比表分组与数值格式化。不碰 Vue 响应式与组件状态，便于单测。
 *
 * 价格合规约束（《明码标价和禁止价格欺诈规定》）：划线价唯一合法基准是最低档（月付）实价 ×
 * 同周期月数，任何金额都由 plans 数据推导，不写死数字。
 */
import { t } from '../i18n/index.js'
import type { PlanRow } from '../composables/domain/usePurchasePlans.js'

export type PurchaseCycle = 'monthly' | 'quarterly' | 'yearly'

export interface FeatureBullet {
  text: string
  /** 右侧醒目的额度（如「每月 1000 次」），两张卡同名对照；没有额度的不填 */
  value?: string
  /** 免费版的同名额度：窄屏不显示免费卡，写在 PRO 这条的说明后面 */
  freeValue?: string
  sub?: string
  highlight?: boolean
}

export interface TierCardView extends PlanRow {
  chineseName: string
  desc: string
  isFree: boolean
  isCurrent: boolean
  isRecommended: boolean
  badge: string
  badgeClass: string
  periodLabel: string
  originalPrice?: number
  /** 被比较价的构成说明（例：按月订阅 12 个月合计 ¥180），避免只标一个无出处的数字 */
  baselineNote?: string
  savingsText?: string
  perMonthText: string
  footerNote: string
  bullets: FeatureBullet[]
}

export interface CardBuildContext {
  /** 当前生效套餐 id（props 优先，其次权益服务） */
  effectivePlanId: string
  /** 调用方显式传入的当前套餐（测试档只对其本人可见） */
  currentPlanId?: string
  isCurrentFree: boolean
  /** 本人实际的 AI 试用总次数（老账号保底更高）；未知时用套餐值 */
  aiTrialTotal?: number
  /** 是否展示临时测试档（localhost / ?test_plan=1） */
  showTestTiers: boolean
}

// ── 周期判定（periodDays 口径统一在此） ──
export const isMonthlyDays = (d: number) => d >= 25 && d <= 35
export const isQuarterlyDays = (d: number) => d >= 80 && d <= 120
export const isYearlyDays = (d: number) => d >= 365

/** plus_* 与 pro_* 为同一档位的历史 / 现行 id */
export function isSamePlanTier(a?: string, b?: string): boolean {
  if (!a || !b) return false
  if (a === b) return true
  const norm = (id: string) => id.replace(/^plus_/, 'pro_')
  return norm(a) === norm(b)
}

/** 套餐名按界面语言显示；plans 表里的名称只有中文，未知档位（测试档等）才用它 */
export function planLabel(planId: string, fallback?: string): string {
  switch (planId.replace(/^plus_/, 'pro_')) {
    case 'free': return t('purchase.freeTierTitle')
    case 'pro_monthly': return t('purchase.card.planMonthly')
    case 'pro_quarterly': return t('purchase.card.planQuarterly')
    case 'pro_yearly': return t('purchase.card.planYearly')
  }
  return fallback || planId
}

/** 浏览器环境下是否允许展示测试档 */
export function detectTestTierEnv(): boolean {
  return typeof window !== 'undefined' && (window.location.search.includes('test_plan=1') || window.location.hostname === 'localhost')
}

// ── 格式化 ──

/** 分 → ¥（仅展示） */
export function yen(cents: number): string {
  return `¥${(cents / 100).toFixed(2).replace(/\.00$/, '')}`
}

/** 卡片主价：整数元不带小数 */
export function priceYuan(cents: number): string {
  const c = cents || 0
  return `¥${(c / 100).toFixed(c % 100 === 0 ? 0 : 2)}`
}

export function days(d: number): string {
  if (!d) return t('purchase.card.lifetime')
  return d % 365 === 0
    ? t('purchase.card.years', { n: d / 365 })
    : d % 30 === 0
      ? t('purchase.card.months', { n: d / 30 })
      : t('purchase.card.days', { n: d })
}

/** 周期折算月数：季 / 年按整月算（365 天视作 12 个月），避免 365/30 得到 12.17 个月 */
export function cycleMonths(periodDays: number): number {
  if (!periodDays) return 0
  if (periodDays >= 350) return 12
  if (isQuarterlyDays(periodDays)) return 3
  if (isMonthlyDays(periodDays)) return 1
  return Math.max(1, Math.round(periodDays / 30))
}

export function perMonth(p: PlanRow): string {
  if (!p.periodDays) return ''
  // 月付（约 30 天周期）本来就是按月计费，不需要重复显示「折合 ¥12/月」
  if (isMonthlyDays(p.periodDays)) return ''
  const months = cycleMonths(p.periodDays)
  if (!months) return ''
  const perMonthCents = Math.round(p.priceCents / months)
  return t('purchase.perMonth', { price: yen(perMonthCents) })
}

/** MiMo 实测：1 token ≈ 1.3 个汉字 / 2.8 个英文字符（docs/AI_TOKEN_AUDIT.md）；中文按「万」、英文按「M」 */
function tokenChars(tokens: number, isZh: boolean): string {
  return isZh ? String(Math.round((tokens * 1.3) / 10000)) : `${Math.round((tokens * 2.8) / 100000) / 10}M`
}

export function fmtFeature(key: string, v: number | undefined, isZh = true): string {
  if (v === undefined || v === null) return t('purchase.notIncluded')
  if (key.endsWith('.bytes')) {
    const gb = v / 1073741824
    return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`
  }
  // token 对用户没有意义，折成大约能处理的字数
  if (key === 'ai.tokens.monthly') return t('purchase.aboutChars', { n: tokenChars(v, isZh) })
  if (key.endsWith('.days')) return t('purchase.unitDays', { n: v })
  if (v >= 10000) return t('purchase.unitWan', { n: Math.round(v / 1000) / 10 })
  if (v <= 1 && !key.includes('.daily') && !key.includes('.max')) return t('purchase.included')
  return String(v)
}

// ── 卡片构建 ──

function buildFreeCard(free: PlanRow, ctx: CardBuildContext): TierCardView {
  return {
    ...free,
    name: t('purchase.freeTierTitle') || '基础免费版',
    chineseName: t('purchase.freeTierTitle') || '基础免费版',
    desc: t('purchase.freeTierSlogan') || '轻量高效，适合日常书签收藏与本地管理。',
    isFree: true,
    isCurrent: ctx.isCurrentFree,
    isRecommended: false,
    badge: ctx.isCurrentFree ? t('purchase.currentPlanBadge') : '',
    badgeClass: 'badge-current',
    periodLabel: t('purchase.card.lifetime'),
    perMonthText: t('purchase.card.freeForever'),
    footerNote: t('purchase.card.freeFooter'),
    bullets: buildFreeBullets(free.features || {}, ctx.aiTrialTotal),
  }
}

/**
 * 权益清单：一条只说一件事，名称 + 额度 + 一句说明；两张卡用同一套名称，左右直接对照。
 * 数值一律取自 plans.features，没有该键就不列（不凭空承诺）。价格与立省只在价格区写，这里不重复。
 */
type LimitRow = { key: string; name: string; value: string; sub: string }
const LIMIT_ROWS: Record<'video' | 'history', LimitRow> = {
  video: { key: 'video.extract.daily', name: 'purchase.card.video', value: 'purchase.card.perDay', sub: 'purchase.card.videoSub' },
  history: { key: 'history.days', name: 'purchase.card.history', value: 'purchase.card.keepDays', sub: 'purchase.card.historySub' },
}

function limitBullet(f: Record<string, number>, id: keyof typeof LIMIT_ROWS, highlight = false): FeatureBullet[] {
  const row = LIMIT_ROWS[id]
  const n = f[row.key]
  return n ? [{ text: t(row.name), value: t(row.value, { n }), sub: t(row.sub), highlight }] : []
}

function buildFreeBullets(f: Record<string, number>, aiTrialTotal?: number): FeatureBullet[] {
  return [
    { text: t('purchase.card.ai'), value: t('purchase.card.aiTrial', { n: aiTrialTotal || f['ai.trial.total'] || 10 }), sub: t('purchase.card.aiTrialSub') },
    // 每日上限只防滥用，不当卖点，也不写数字
    { text: t('purchase.card.manualCheck'), sub: t('purchase.card.manualCheckSub') },
    ...limitBullet(f, 'video'),
    ...limitBullet(f, 'history'),
    { text: t('purchase.card.base'), sub: t('purchase.card.baseSub') },
    // 合规修订：加密范围如实说明为仅账号字段，其余内容明文存储
    { text: t('purchase.card.sync'), sub: t('purchase.card.syncSub') },
  ]
}

function buildPaidBullets(f: Record<string, number>): FeatureBullet[] {
  const list: FeatureBullet[] = []
  const monthly = f['ai.requests.monthly']
  const daily = f['ai.requests.daily']
  if (monthly || daily) {
    list.push({
      text: t('purchase.card.ai'),
      value: monthly ? t('purchase.card.perMonth', { n: monthly }) : t('purchase.card.perDay', { n: daily }),
      sub: monthly && daily ? t('purchase.card.aiSub', { d: daily }) : t('purchase.card.aiSubNoCap'),
      highlight: true,
    })
    list.push({ text: t('purchase.card.autofill'), sub: t('purchase.card.autofillSub'), highlight: true })
    list.push({ text: t('purchase.card.semantic'), sub: t('purchase.card.semanticSub'), highlight: true })
  }
  if (f['linkcheck.auto']) {
    list.push({
      text: t('purchase.card.autoCheck'),
      value: t('purchase.card.weekly'),
      sub: t('purchase.card.autoCheckSub', { n: f['linkcheck.auto.max'] || 500 }),
      highlight: true,
    })
    list.push({ text: t('purchase.card.batchCheck'), sub: t('purchase.card.batchCheckSub'), highlight: true })
  }
  list.push(...limitBullet(f, 'video', true), ...limitBullet(f, 'history', true))
  if (f['vault.sync']) list.push({ text: t('purchase.card.vault'), sub: t('purchase.card.vaultSub'), highlight: true })
  if (f['api.access']) {
    list.push({
      text: t('purchase.card.api'),
      value: f['api.requests.daily'] ? t('purchase.card.perDay', { n: f['api.requests.daily'] }) : undefined,
      sub: t('purchase.card.apiSub'),
      highlight: true,
    })
  }
  return list
}

function buildPaidCard(p: PlanRow, monthlyBaseCents: number, ctx: CardBuildContext): TierCardView {
  const d = p.periodDays || 0
  const isYearly = isYearlyDays(d)
  const isQuarterly = isQuarterlyDays(d)
  const isMonthly = isMonthlyDays(d)
  const isTest = d <= 7

  const isCurrent = isSamePlanTier(ctx.effectivePlanId, p.planId)
  const isRecommended = isYearly // 年付设为推荐最划算档

  let chineseName = p.name || 'PRO'
  let desc = t('purchase.card.proDesc')
  let footerNote = t('purchase.card.proFooter')

  // 原价与立省一律由数据推导，不写死数字（改价后文案自动跟随，也不会出现"省 ¥60"与实价矛盾）
  let baseCents = 0
  if (isQuarterly && monthlyBaseCents > 0) baseCents = monthlyBaseCents * 3
  else if (isYearly && monthlyBaseCents > 0) baseCents = monthlyBaseCents * 12
  const savingCents = baseCents > p.priceCents ? baseCents - p.priceCents : 0
  const savingPct = baseCents > 0 && savingCents > 0 ? Math.round((savingCents / baseCents) * 100) : 0
  const originalPrice: number | undefined = savingCents > 0 ? Math.round(baseCents / 100) : undefined
  const baselineMonths = isYearly ? 12 : isQuarterly ? 3 : 0
  const baselineNote = savingCents > 0 && baselineMonths > 0
    ? t('purchase.card.baselineNote', { months: baselineMonths, price: yen(baseCents) })
    : undefined
  let savingsText: string | undefined

  if (isYearly) {
    // 合规修订：去限时/限量包装与硬编码月均金额；省额注明「较按月订阅同周期合计省」
    chineseName = t('purchase.card.planYearly')
    desc = t('purchase.yearlySlogan') || '适合高频使用，订阅期内价格不变'
    footerNote = t('purchase.earlyBirdFootnote') || '订阅期内价格锁定：开通即锁定当期价格，整个订阅期内不再调价；到期续费按届时公示价格。'
    if (savingCents > 0) savingsText = t('purchase.card.savingYearly', { price: yen(savingCents), pct: savingPct })
  } else if (isQuarterly) {
    chineseName = t('purchase.card.planQuarterly')
    desc = t('purchase.quarterlySlogan') || '按季订阅，功能与其他 PRO 档位相同，折算每月更优惠'
    footerNote = t('purchase.quarterlyFootnote') || '单次开通即刻生效，季度进阶优选，到期不自动续费。'
    if (savingCents > 0) savingsText = t('purchase.card.savingQuarterly', { price: yen(savingCents), pct: savingPct })
  } else if (isMonthly) {
    chineseName = t('purchase.card.planMonthly')
    desc = t('purchase.monthlySlogan') || '灵活按月进阶，解锁轻量平台解析与 AI 知识深加工，无续费压力。'
    footerNote = t('purchase.monthlyFootnote') || '单次开通即刻生效，随订随用，到期不自动续费。'
    // 月付即基准价，没有可对比的更高参照价——不显示划线原价与立省
  }

  let badge = ''
  let badgeClass = ''
  if (isCurrent) {
    badge = t('purchase.currentPlanBadge')
    badgeClass = 'badge-current'
  } else if (isRecommended) {
    badge = t('purchase.earlyBirdBadge')
    badgeClass = 'badge-recommended'
  } else if (isQuarterly) {
    badge = t('purchase.quarterlyBadge')
    badgeClass = 'badge-discount'
  } else if (isMonthly) {
    badge = t('purchase.monthlyBadge')
    badgeClass = 'badge-discount'
  } else if (isTest) {
    badge = t('purchase.card.testBadge')
    badgeClass = 'badge-test'
  }

  return {
    ...p,
    chineseName,
    desc,
    footerNote,
    isFree: false,
    isCurrent,
    isRecommended,
    badge,
    badgeClass,
    originalPrice,
    baselineNote,
    savingsText,
    periodLabel: isYearly ? t('purchase.card.yearUnit') : isQuarterly ? t('purchase.card.quarterUnit') : isMonthly ? t('purchase.card.monthUnit') : days(d),
    perMonthText: perMonth(p),
    bullets: buildPaidBullets(p.features || {}),
  }
}

/** plans 表 → 全部展示卡片（免费版在前，付费档按价格升序，测试档按环境过滤） */
export function buildDisplayCards(all: PlanRow[], ctx: CardBuildContext): TierCardView[] {
  if (!all.length) return []
  const list: TierCardView[] = []

  const free = all.find((p) => p.priceCents === 0 || p.planId === 'free')
  if (free) list.push(buildFreeCard(free, ctx))

  const paid = all
    .filter((p) => p.priceCents > 0)
    .filter((p) => {
      const isTestTier = p.priceCents < 100 || p.name.includes('测试') || (p.periodDays || 0) <= 7
      return !isTestTier || ctx.showTestTiers || ctx.currentPlanId === p.planId
    })
    .sort((a, b) => a.priceCents - b.priceCents)

  // 划线原价的唯一合法基准：最低档（月付）实价。季付 ×3、年付 ×12 即"按月订满同周期"的
  // 真实支出；任何高于该值的"原价"都构成《明码标价和禁止价格欺诈规定》下的虚构原价。
  const monthlyBaseCents = all.find((p) => isMonthlyDays(p.periodDays || 0) && p.priceCents > 0)?.priceCents ?? 0

  const freeValues = new Map((list[0]?.bullets || []).map((b) => [b.text, b.value]))
  for (const p of paid) {
    const card = buildPaidCard(p, monthlyBaseCents, ctx)
    list.push({ ...card, bullets: card.bullets.map((b) => ({ ...b, freeValue: freeValues.get(b.text) })) })
  }
  return list
}

/** 卡片是否属于该周期（免费卡由调用方单独保留） */
export function cardMatchesCycle(c: { periodDays: number }, cycle: PurchaseCycle): boolean {
  if (cycle === 'monthly') return c.periodDays === 30
  if (cycle === 'quarterly') return isQuarterlyDays(c.periodDays)
  return isYearlyDays(c.periodDays)
}

/** 顶部周期筛选：免费卡常驻 */
export function filterCardsByCycle(cards: TierCardView[], cycle: PurchaseCycle): TierCardView[] {
  return cards.filter((c) => c.isFree || cardMatchesCycle(c, cycle))
}

/**
 * 计算默认选中的周期与套餐；无可选时返回 null（保持现状）。
 * 优先级：续费提醒偏好年付 → 当前所在档 → 当前周期 tab 对应档。
 */
export function pickPlanSelection(
  list: PlanRow[],
  opts: { effectivePlanId: string; preferCycle: string | null | undefined; currentCycle: PurchaseCycle },
): { cycle: PurchaseCycle; planId: string } | null {
  if (!list.length) return null
  const current = list.find((p) => isSamePlanTier(opts.effectivePlanId, p.planId) && p.priceCents > 0)
  const monthly = list.find((p) => p.periodDays === 30 && p.priceCents > 0)
  const quarterly = list.find((p) => isQuarterlyDays(p.periodDays || 0) && p.priceCents > 0)
  const yearly = list.find((p) => isYearlyDays(p.periodDays || 0) && p.priceCents > 0)

  // 从续费提醒打开：优先选中年付（续费时刻是推荐年付最自然的时机）
  if (opts.preferCycle === 'yearly' && yearly) return { cycle: 'yearly', planId: yearly.planId }
  if (current) {
    const d = current.periodDays || 0
    const cycle: PurchaseCycle = isYearlyDays(d) ? 'yearly' : isQuarterlyDays(d) ? 'quarterly' : 'monthly'
    return { cycle, planId: current.planId }
  }
  const c = opts.currentCycle
  const planId = c === 'yearly'
    ? yearly?.planId || ''
    : c === 'quarterly'
      ? quarterly?.planId || ''
      : monthly?.planId || yearly?.planId || ''
  return { cycle: c, planId }
}

// ── 对比表 ──

export interface CompareCol {
  id: string
  /** 该列代表的套餐 id：各 PRO 档权益相同时合成一列 */
  planIds: string[]
  name: string
  features: Record<string, number>
}

export interface CompareGroup {
  key: string
  rows: { key: string }[]
}

const COMPARE_GROUP_ORDER = ['ai', 'linkcheck', 'video', 'sync', 'api']
/** 组内行序；未列出的排在后面 */
const COMPARE_ROW_ORDER = [
  'ai.trial.total', 'ai.requests.monthly', 'ai.requests.daily', 'ai.tokens.monthly', 'ai.autofill', 'ai.semantic', 'ai.sessions.max',
  'linkcheck.daily', 'linkcheck.auto', 'linkcheck.auto.max', 'linkcheck.batch', 'api.access', 'api.requests.daily', 'api.tokens.max',
]
const rowRank = (k: string) => { const i = COMPARE_ROW_ORDER.indexOf(k); return i < 0 ? COMPARE_ROW_ORDER.length : i }

export function buildCompareCols(plans: PlanRow[]): CompareCol[] {
  // 智能填写、语义搜索、批量处理失效链接按「是否 PRO」放行，plans.features 里没有对应的键，这里补上才能进对比表
  const cols = plans.map((p) => ({
    id: p.planId,
    planIds: [p.planId],
    name: planLabel(p.planId, p.name),
    paid: p.priceCents > 0,
    features: { ...(p.features || {}), ...(p.priceCents > 0 ? { 'ai.autofill': 1, 'ai.semantic': 1, 'linkcheck.batch': 1 } : {}) } as Record<string, number>,
  }))
  const sig = (f: Record<string, number>) => JSON.stringify(Object.entries(f).sort(([a], [b]) => (a < b ? -1 : 1)))
  const out: CompareCol[] = []
  let pro: CompareCol | undefined
  for (const { paid, ...col } of cols) {
    if (paid && pro && sig(pro.features) === sig(col.features)) {
      pro.planIds.push(col.id)
      pro.name = 'PRO'
    } else {
      out.push(col)
      if (paid) pro = col
    }
  }
  return out
}

/** 有对外名称的权益才进对比表：内部上限（如私密空间条数）和已停用的次数不展示 */
const hasFeatureLabel = (k: string) => t(`purchase.features.${k}`) !== `purchase.features.${k}`

/** feature 键按前缀分组（未知前缀归入 sync） */
export function buildCompareGroups(cols: CompareCol[]): CompareGroup[] {
  const keys = new Set<string>()
  for (const col of cols) for (const k of Object.keys(col.features)) if (hasFeatureLabel(k)) keys.add(k)
  const groups = new Map<string, string[]>()
  for (const k of keys) {
    const head = k.split('.')[0]
    const g = COMPARE_GROUP_ORDER.includes(head) ? head : 'sync'
    if (!groups.has(g)) groups.set(g, [])
    groups.get(g)!.push(k)
  }
  return COMPARE_GROUP_ORDER
    .filter((g) => groups.has(g))
    .map((g) => ({ key: g, rows: groups.get(g)!.sort((a, b) => rowRank(a) - rowRank(b)).map((key) => ({ key })) }))
}
