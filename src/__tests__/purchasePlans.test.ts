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

const ctx = { effectivePlanId: 'free', isCurrentFree: true, isZh: true, showTestTiers: false }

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
    expect(buildCompareGroups(cols).flatMap((g) => g.rows.map((r) => r.key))).toEqual(['history.days', 'video.extract.daily'])
  })

  it('对比表按前缀分组，未知前缀归入 sync', () => {
    const groups = buildCompareGroups(buildCompareCols(PLANS))
    expect(groups.map((g) => g.key)).toEqual(['sync', 'ai'])
    expect(groups[0].rows.map((r) => r.key)).toContain('history.days')
  })
})
