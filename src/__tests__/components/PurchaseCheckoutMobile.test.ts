/** 手机收银台：只有一部手机也能看懂怎么付，不再让人扫自己屏幕上的码 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import PurchaseCheckoutDialog from '../../components/modals/purchase/PurchaseCheckoutDialog.vue'
import type { PaymentOrder } from '../../composables/domain/usePayment.js'
import { isPhoneBrowser, isWeChatBrowser } from '../../lib/payDevice.js'

const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1'
const WECHAT = IPHONE + ' MicroMessenger/8.0.50'
const DESKTOP = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/140.0 Safari/537.36'
const WAP = 'https://openapi.alipay.com/gateway.do?method=alipay.trade.wap.pay'

const setUA = (ua: string) => vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
const mk = (o: Partial<PaymentOrder> = {}): PaymentOrder => ({
  orderId: 'o1', planId: 'plus_yearly', amountCents: 10800, channel: 'alipay', status: 'pending',
  qrCode: WAP, payUrl: WAP, expiresAt: new Date(Date.now() + 600_000).toISOString(), ...o,
})
const plan = { planId: 'plus_yearly', name: 'PRO 年付', chineseName: 'PRO 年付', priceCents: 10800, periodLabel: '年', bullets: [] }
function open(props: Record<string, unknown> = {}) {
  return mount(PurchaseCheckoutDialog, {
    props: { plan, channel: 'alipay', qrDataUrl: 'data:image/png;base64,x', creating: false, error: null, order: mk(), countdown: '09:59', expired: false, isUserPro: false, ...props } as never,
  })
}
const btn = (w: ReturnType<typeof open>) => w.find('[data-testid="alipay-open"]')

afterEach(() => vi.restoreAllMocks())

describe('设备判断', () => {
  it.each([[IPHONE, true, false], [WECHAT, true, true], [DESKTOP, false, false], [DESKTOP + ' MicroMessenger/7.0 WindowsWechat', false, true]])('%s', (ua, phone, wx) => {
    setUA(ua)
    expect([isPhoneBrowser(), isWeChatBrowser()]).toEqual([phone, wx])
  })
})

describe('手机收银台', () => {
  it('支付宝：显示大按钮，不显示二维码，也不叫人扫码', () => {
    setUA(IPHONE)
    const w = open()
    expect(btn(w).attributes('href')).toBe(WAP)
    expect(btn(w).text()).toContain('打开支付宝付款')
    expect(w.find('.pur-qr-frame').exists()).toBe(false)
    expect(w.text()).not.toContain('扫')
    expect(w.text()).toContain('付完回到这里')
    expect(w.text()).toContain('09:59')
    expect(w.text()).not.toContain('二维码')
  })
  it('支付宝：查单回来的订单没有单独付款链接时按钮仍在；非官方地址不给按钮', () => {
    setUA(IPHONE)
    expect(btn(open({ order: mk({ payUrl: null }) })).attributes('href')).toBe(WAP)
    expect(btn(open({ order: mk({ payUrl: null, qrCode: 'https://evil.test/' }) })).exists()).toBe(false)
  })
  it('支付宝：过期后收起按钮，给重新创建', () => {
    setUA(IPHONE)
    const w = open({ expired: true })
    expect(btn(w).exists()).toBe(false)
    expect(w.text()).toContain('重新')
    expect(w.text()).not.toContain('二维码')
  })
  it('支付宝：下单中与下单失败照常显示状态，不出按钮', () => {
    setUA(IPHONE)
    expect(btn(open({ qrDataUrl: '', creating: true, order: null })).exists()).toBe(false)
    const w = open({ qrDataUrl: '', error: 'channel_error', order: null })
    expect(btn(w).exists()).toBe(false)
    expect(w.find('.pur-btn-retry').exists()).toBe(true)
  })
  it('微信支付：保留二维码，说明要用另一台设备扫，只有一部手机就换办法', () => {
    setUA(IPHONE)
    const w = open({ channel: 'wechat', order: mk({ channel: 'wechat', qrCode: 'weixin://x', payUrl: null }) })
    expect(w.find('.pur-qr-frame img').exists()).toBe(true)
    const tip = w.find('[data-testid="wechat-phone-tip"]').text()
    expect(tip).toContain('另一台')
    expect(tip).toContain('电脑')
    expect(tip).toContain('相册')
  })
  it('在微信里打开：提示改用浏览器，不给会被拦的支付宝按钮', () => {
    setUA(WECHAT)
    const w = open()
    expect(btn(w).exists()).toBe(false)
    expect(w.find('[data-testid="wechat-browser-tip"]').text()).toContain('浏览器打开')
  })
  it('电脑：仍是二维码与网页支付小链接，没有手机提示', () => {
    setUA(DESKTOP)
    const w = open()
    expect(btn(w).exists()).toBe(false)
    expect(w.find('.pur-qr-frame').exists()).toBe(true)
    expect(w.find('.pur-direct-pay-link').attributes('href')).toBe(WAP)
    expect(w.find('[data-testid="wechat-phone-tip"]').exists()).toBe(false)
    expect(w.text()).toContain('扫描二维码完成支付')
  })
})
