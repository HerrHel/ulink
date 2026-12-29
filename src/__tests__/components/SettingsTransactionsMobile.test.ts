/**
 * @vitest-environment jsdom
 * 交易记录：窄屏每笔两行、点开看订单号；宽屏仍是表格。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { ref } from 'vue'
import { useUIStore } from '../../stores/ui.js'
import { setLocale } from '../../i18n/index.js'

const base = { planId: 'plus_yearly', planName: 'PRO 年付', createdAt: '2026-12-27T01:00:11', paidAt: null, typeLabel: '', channelLabel: '', statusLabel: '', redeemCode: null }
const list = [
  { ...base, orderId: 'ord_a', type: 'purchase', channel: 'wechat', status: 'paid', amountCents: 10800, amountYen: '108.00' },
  { ...base, orderId: 'ord_b', type: 'redeem', channel: 'redeem', status: 'paid', amountCents: 0, amountYen: '0.00', redeemCode: 'CODE-1' },
]
vi.mock('../../components/shell/settings/settingsContext.js', () => ({
  useSettingsContext: () => ({
    fetchTransactions: vi.fn(), formatTxTime: (s: string) => s, prevTxPage: vi.fn(), nextTxPage: vi.fn(),
    hasNextTx: ref(false), hasPrevTx: ref(false), txPageSize: ref(10), txPage: ref(1), totalTx: ref(2),
    loadingTx: ref(false), transactions: ref(list), refreshEntitlement: vi.fn(),
    entitlement: ref({ isPaid: false, planId: 'free' }), auth: { isLoggedIn: true, user: null }, showPurchase: ref(false), aiQuota: ref(null),
  }),
}))
import SettingsBillingTab from '../../components/shell/settings/SettingsBillingTab.vue'

function render(mobile: boolean) {
  useUIStore().isMobile = mobile
  return mount(SettingsBillingTab, { global: { stubs: { SettingsApiTokensCard: true, SettingsDeleteAccountCard: true } } })
}

describe('设置 · 交易记录', () => {
  beforeEach(() => { setActivePinia(createPinia()); setLocale('zh-CN') })

  it('窄屏：默认只有名称、金额、时间、状态；点开才有订单号，且同时只展开一笔', async () => {
    const w = render(true)
    expect(w.find('.sp-tx-table').exists()).toBe(false)
    const rows = w.findAll('.sp-tx-item-main')
    expect(rows).toHaveLength(2)
    expect(rows[0].text()).toContain('¥ 108.00')
    expect(rows[0].text()).toContain('已完成')
    expect(w.text()).not.toContain('ord_a')

    await rows[0].trigger('click')
    expect(w.find('.sp-tx-detail').text()).toContain('ord_a')
    expect(w.find('.sp-tx-detail').text()).toContain('微信支付')

    await rows[1].trigger('click')
    expect(w.findAll('.sp-tx-detail')).toHaveLength(1)
    expect(w.find('.sp-tx-detail').text()).toContain('CODE-1')
    await rows[1].trigger('click')
    expect(w.find('.sp-tx-detail').exists()).toBe(false)
  })

  it('宽屏：仍是完整表格', () => {
    const w = render(false)
    expect(w.find('.sp-tx-list').exists()).toBe(false)
    expect(w.find('.sp-tx-table').text()).toContain('ord_a')
  })
})
