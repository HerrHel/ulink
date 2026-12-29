import { describe, it, expect } from 'vitest'
import {
  buildCompareCols,
  buildCompareGroups,
  buildDisplayCards,
  cycleMonths,
  filterCardsByCycle,
  isSamePlanTier,
  pickPlanSelection,
  priceYuan,
  yen,
} from '../lib/purchasePlans.js'
import type { PlanRow } from '../composables/domain/usePurchasePlans.js'

// 与线上 plans 表同构：月付 ¥15 / 季付 ¥36 / 年付 ¥108
const PLANS: PlanRow[] = [
  { planId: 'free', name: '免费版', priceCents: 0, currency: 'CNY', periodDays: 0, features: { 'history.days': 7 } },
  { planId: 'plus_monthly', name: 'PRO 月付', priceCents: 1500, currency: 'CNY', periodDays: 30, features: { 'history.days': 365 } },
  { planId: 'pro_quarterly', name: 'PRO 季付', priceCents: 3600, currency: 'CNY', periodDays: 90, features: { 'history.days': 365 } },
  { planId: 'plus_yearly', name: 'PRO 年付', priceCents: 10800, currency: 'CNY', periodDays: 365, features: { 'history.days': 365, 'ai.requests.daily': 100 } },
  { planId: 'test_1d', name: '测试档', priceCents: 1, currency: 'CNY', periodDays: 1 },
]

const ctx = { effectivePlanId: 'free', isCurrentFree: true, showTestTiers: false }

describe('purchasePlans 纯计算模型', () => {
  it('格式化：yen 去掉 .00、priceYuan 整数元不带小数、周期折算整月', () => {
    expect(yen(10800)).toBe('¥108')
    expect(yen(1550)).toBe('¥15.50')
    expect(priceYuan(3600)).toBe('¥36')
    expect(priceYuan(1)).toBe('¥0.01')
    expect(cycleMonths(365)).toBe(12)
    expect(cycleMonths(90)).toBe(3)
    expect(cycleMonths(30)).toBe(1)
  })

  it('plus_ / pro_ 前缀视为同一档位', () => {
    expect(isSamePlanTier('plus_yearly', 'pro_yearly')).toBe(true)
    expect(isSamePlanTier('plus_yearly', 'plus_monthly')).toBe(false)
    expect(isSamePlanTier(undefined, 'free')).toBe(false)
  })

  it('被比较价 = 月付实价 × 同周期月数；月付不显示划线价', () => {
    const cards = buildDisplayCards(PLANS, ctx)
    const yearly = cards.find((c) => c.planId === 'plus_yearly')!
    const quarterly = cards.find((c) => c.planId === 'pro_quarterly')!
    const monthly = cards.find((c) => c.planId === 'plus_monthly')!
    expect(yearly.originalPrice).toBe(180)
    expect(quarterly.originalPrice).toBe(45)
    expect(monthly.originalPrice).toBeUndefined()
    expect(yearly.isRecommended).toBe(true)
  })

  it('测试档默认隐藏，showTestTiers 或本人当前档时可见', () => {
    expect(buildDisplayCards(PLANS, ctx).some((c) => c.planId === 'test_1d')).toBe(false)
    expect(buildDisplayCards(PLANS, { ...ctx, showTestTiers: true }).some((c) => c.planId === 'test_1d')).toBe(true)
    expect(buildDisplayCards(PLANS, { ...ctx, currentPlanId: 'test_1d' }).some((c) => c.planId === 'test_1d')).toBe(true)
  })

  it('周期筛选保留免费卡', () => {
    const cards = buildDisplayCards(PLANS, ctx)
    expect(filterCardsByCycle(cards, 'yearly').map((c) => c.planId)).toEqual(['free', 'plus_yearly'])
    expect(filterCardsByCycle(cards, 'monthly').map((c) => c.planId)).toEqual(['free', 'plus_monthly'])
  })

  it('默认选中：续费提醒偏好年付 > 当前档 > 当前 tab', () => {
    expect(pickPlanSelection(PLANS, { effectivePlanId: 'plus_monthly', preferCycle: 'yearly', currentCycle: 'yearly' }))
      .toEqual({ cycle: 'yearly', planId: 'plus_yearly' })
    expect(pickPlanSelection(PLANS, { effectivePlanId: 'pro_quarterly', preferCycle: null, currentCycle: 'yearly' }))
      .toEqual({ cycle: 'quarterly', planId: 'pro_quarterly' })
    expect(pickPlanSelection(PLANS, { effectivePlanId: 'free', preferCycle: null, currentCycle: 'monthly' }))
      .toEqual({ cycle: 'monthly', planId: 'plus_monthly' })
    expect(pickPlanSelection([], { effectivePlanId: 'free', preferCycle: null, currentCycle: 'yearly' })).toBeNull()
  })

  it('对比表只列有对外名称的权益，内部上限与已停用的次数不出现', () => {
    const cols = buildCompareCols([{ ...PLANS[0], features: { 'history.days': 7, 'vault.items.max': 5000, 'video.deep.daily': 2, 'video.extract.daily': 1 } }])
    expect(buildCompareGroups(cols).flatMap((g) => g.rows.map((r) => r.key))).toEqual(['video.extract.daily', 'history.days'])
  })

  it('对比表按前缀分组，未知前缀归入 sync', () => {
    const groups = buildCompareGroups(buildCompareCols(PLANS))
    expect(groups.map((g) => g.key)).toEqual(['ai', 'sync'])
    expect(groups[1].rows.map((r) => r.key)).toContain('history.days')
  })

  // 与线上 plans 的 PRO 权益同构（迁移 20261209000007 / 20261215000001 / 20261215000002 / 20261227000002）
  const PRO = {
    'history.days': 365, 'linkcheck.auto': 1, 'linkcheck.daily': 50, 'linkcheck.auto.max': 500, 'video.extract.daily': 10,
    'ai.requests.monthly': 1000, 'ai.requests.daily': 100, 'ai.tokens.monthly': 6000000, 'ai.sessions.max': 50,
    'api.access': 1, 'api.requests.daily': 2000, 'api.tokens.max': 5, 'vault.sync': 1, 'vault.items.max': 5000,
  }
  const FULL = PLANS.slice(0, 4).map((p) => ({ ...p, features: p.priceCents ? PRO : { 'history.days': 7, 'ai.trial.total': 10, 'linkcheck.daily': 3, 'video.extract.daily': 1 } }))

  it('权益清单：名称与额度分开、数值取自 plans，三个 PRO 档完全一致且不混入价格与免费权益', () => {
    const [free, ...paid] = buildDisplayCards(FULL, ctx)
    const rows = paid[0].bullets.map((b) => [b.text, b.value])
    expect(rows).toEqual([
      ['AI 使用次数', '每月 1000 次'],
      ['新书签自动填写', undefined],
      ['语义搜索', undefined],
      ['自动检查失效链接', '每周 1 次'],
      ['手动检查失效链接', '每天 50 次'],
      ['视频链接摘要', '每天 10 次'],
      ['云端历史版本', '保留 365 天'],
      ['私密空间多设备同步', undefined],
      ['接入 Claude、Cursor 等 AI 工具', '每天 2000 次'],
    ])
    expect(paid[0].bullets[0].sub).toContain('单日最多 100 次')
    for (const c of paid) expect(c.bullets).toEqual(paid[0].bullets)
    expect(JSON.stringify(paid[0].bullets)).not.toMatch(/¥|省|purchase\./)
    expect(free.bullets.slice(0, 4).map((b) => [b.text, b.value])).toEqual([
      ['AI 使用次数', '共 10 次'], ['手动检查失效链接', '每天 3 次'], ['视频链接摘要', '每天 1 次'], ['云端历史版本', '保留 7 天'],
    ])
    // 窄屏没有免费卡：同名额度带到 PRO 这一条上，PRO 独有的不带
    expect(paid[0].bullets.filter((b) => b.freeValue).map((b) => [b.text, b.freeValue])).toEqual([
      ['AI 使用次数', '共 10 次'], ['手动检查失效链接', '每天 3 次'], ['视频链接摘要', '每天 1 次'], ['云端历史版本', '保留 7 天'],
    ])
    // 老账号试用保底更高：按本人实际总次数显示
    expect(buildDisplayCards(FULL, { ...ctx, aiTrialTotal: 30 })[0].bullets[0].value).toBe('共 30 次')
  })

  it('对比表：PRO 各档权益相同时合成一列，权益不同则分列', () => {
    const cols = buildCompareCols(FULL)
    expect(cols.map((c) => c.name)).toEqual(['基础免费版', 'PRO'])
    expect(cols[1].planIds).toEqual(['plus_monthly', 'pro_quarterly', 'plus_yearly'])
    const keys = buildCompareGroups(cols).flatMap((g) => g.rows.map((r) => r.key))
    expect(keys).toEqual(expect.arrayContaining(['ai.autofill', 'ai.semantic', 'vault.sync']))
    expect(keys).not.toContain('vault.items.max')
    expect(buildCompareCols(PLANS.slice(0, 4))).toHaveLength(3)
  })
})

describe('PRO 次数说法', () => {
  it('PRO 有每月上限，任何文案都不得写成不限次', async () => {
    const { zh } = await import('../locales/zh.js')
    const { en } = await import('../locales/en.js')
    expect(JSON.stringify(zh)).not.toMatch(/PRO[^"]{0,8}不限次/)
    expect(JSON.stringify(en)).not.toMatch(/PRO (is unlimited|for unlimited)/)
  })
})
