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
  isZh: boolean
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

export function fmtFeature(key: string, v: number | undefined): string {
  if (v === undefined || v === null) return t('purchase.notIncluded')
  if (key.endsWith('.bytes')) {
    const gb = v / 1073741824
    return `${gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10} GB`
  }
  if (key.endsWith('.days')) return t('purchase.unitDays', { n: v })
  if (v >= 10000) return t('purchase.unitWan', { n: Math.round(v / 1000) / 10 })
  if (v <= 1 && !key.includes('.daily') && !key.includes('.max')) return t('purchase.included')
  return String(v)
}

// ── 卡片构建 ──

function buildFreeCard(free: PlanRow, ctx: CardBuildContext): TierCardView {
  const trial = free.features?.['ai.trial.total'] ?? 10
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
    bullets: [
      // 合规修订：加密范围改为仅账号字段，其余明文；已下线能力改为轻量平台解析
      { text: t('purchase.card.freeB1'), sub: t('purchase.card.freeB1Sub') },
      { text: t('purchase.card.freeB2'), sub: t('purchase.card.freeB2Sub') },
      // AI 为 PRO 专属，免费为终身试用次数（plans.features['ai.trial.total']）
      { text: t('purchase.card.freeB3', { n: trial }), sub: t('purchase.card.freeB3Sub', { n: trial }) },
      { text: t('purchase.card.freeB4'), sub: t('purchase.card.freeB4Sub') },
      { text: t('purchase.card.freeB5'), sub: t('purchase.card.freeB5Sub') },
      // 天数取自 plans.features（单一真源），避免文案与云端清理口径漂移
      { text: t('purchase.card.freeB6', { n: free.features?.['history.days'] ?? 7 }), sub: t('purchase.card.freeB6Sub') },
    ],
  }
}

function buildPaidBullets(
  p: PlanRow,
  kind: { isYearly: boolean; isQuarterly: boolean; isMonthly: boolean },
  saving: { cents: number; pct: number },
  isZh: boolean,
): FeatureBullet[] {
  const f = p.features || {}
  // MiMo 实测：1 token ≈ 1.3 个汉字 / 2.8 个英文字符（docs/AI_TOKEN_AUDIT.md）；原先一律按 2 算，中文多报了约一半
  const aiCharsNum = f['ai.tokens.monthly'] ? Math.round((f['ai.tokens.monthly'] * (isZh ? 1.3 : 2.8)) / 10000) : Number(t('purchase.card.aiCharsFallback'))
  // n 按语言格式化：中文「780」（万字），英文「16.8M」（百万字，避免「6000k」）
  const aiChars = isZh ? aiCharsNum : `${aiCharsNum / 100}M`

  const bullets: FeatureBullet[] = [
    // 合规修订：平台视频深度解析已下线，能力名统一为轻量平台解析与聊天媒体解析
    { text: t('purchase.card.b1'), sub: t('purchase.card.b1Sub'), highlight: true },
    { text: t('purchase.card.b2'), sub: t('purchase.card.b2Sub'), highlight: true },
    {
      // r：每月 AI 次数（plans.features 真源）。迁移上线前 plans 里还没有该键，
      // 按旧口径展示每日次数，避免页面承诺与服务端实际执行的限额不一致
      text: f['ai.requests.monthly']
        ? t('purchase.card.b3', { n: aiChars, r: Number(f['ai.requests.monthly']) })
        : t('purchase.card.b3Legacy', { n: aiChars, d: Number(f['ai.requests.daily']) || 100 }),
      sub: t('purchase.card.b3Sub'),
      highlight: true,
    },
    { text: t('purchase.card.b4'), sub: t('purchase.card.b4Sub', { n: f['linkcheck.auto.max'] || 500 }), highlight: true },
    // 云端历史保留期：PRO 相对免费版的真实差异点，天数取自 plans.features
    ...(f['history.days'] ? [{ text: t('purchase.card.b7', { n: f['history.days'] }), sub: t('purchase.card.b7Sub'), highlight: true }] : []),
    // 合规修订：加密范围如实说明为仅账号字段，其余内容明文存储
    { text: t('purchase.card.b5'), sub: t('purchase.card.b5Sub'), highlight: false },
    { text: t('purchase.card.b6'), sub: t('purchase.card.b6Sub'), highlight: false },
  ]

  if (kind.isYearly) {
    // 合规修订：改为中性表述「订阅期内价格锁定」，不暗示限时/限量
    bullets.unshift({
      text: t('purchase.card.yearlyExtraTitle'),
      sub: saving.cents > 0 ? t('purchase.card.yearlyExtraSubSaving', { price: yen(saving.cents) }) : t('purchase.card.yearlyExtraSub'),
      highlight: true,
    })
  } else if (kind.isQuarterly) {
    bullets.unshift({
      text: saving.cents > 0
        ? t('purchase.card.quarterlyExtraTitle', { price: yen(saving.cents), pct: saving.pct })
        : t('purchase.card.quarterlyExtraTitleNoSaving'),
      sub: t('purchase.card.quarterlyExtraSub', { perMonth: perMonth(p) }),
      highlight: true,
    })
  } else if (kind.isMonthly) {
    bullets.unshift({ text: t('purchase.card.monthlyExtraTitle'), sub: t('purchase.card.monthlyExtraSub'), highlight: true })
  }
  return bullets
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
  const savingYuan = Math.round(savingCents / 100)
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
    if (savingCents > 0) savingsText = t('purchase.card.savingQuarterly', { price: yen(savingCents), pct: savingPct, perMonth: perMonth(p) })
  } else if (isMonthly) {
    chineseName = t('purchase.card.planMonthly')
    desc = t('purchase.monthlySlogan') || '灵活按月进阶，解锁轻量平台解析与 AI 知识深加工，无续费压力。'
    footerNote = t('purchase.monthlyFootnote') || '单次开通即刻生效，随订随用，到期不自动续费。'
    // 月付即基准价，没有可对比的更高参照价——不显示划线原价与立省
  }

  let badge = ''
  let badgeClass = ''
  const savingSuffix = savingYuan > 0 ? t('purchase.card.savingSuffix', { price: yen(savingCents) }) : ''
  if (isCurrent) {
    badge = t('purchase.currentPlanBadge')
    badgeClass = 'badge-current'
  } else if (isRecommended) {
    badge = `${t('purchase.earlyBirdBadge')}${savingSuffix}`
    badgeClass = 'badge-recommended'
  } else if (isQuarterly) {
    badge = `${t('purchase.quarterlyBadge')}${savingSuffix}`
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
    bullets: buildPaidBullets(p, { isYearly, isQuarterly, isMonthly }, { cents: savingCents, pct: savingPct }, ctx.isZh),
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

  for (const p of paid) list.push(buildPaidCard(p, monthlyBaseCents, ctx))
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
  name: string
  features: Record<string, number>
}

export interface CompareGroup {
  key: string
  rows: { key: string }[]
}

const COMPARE_GROUP_ORDER = ['sync', 'linkcheck', 'ai', 'video', 'api']

export function buildCompareCols(plans: PlanRow[]): CompareCol[] {
  return plans.map((p) => ({ id: p.planId, name: planLabel(p.planId, p.name), features: (p.features || {}) as Record<string, number> }))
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
    .map((g) => ({ key: g, rows: groups.get(g)!.map((key) => ({ key })) }))
}
