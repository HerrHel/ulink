/** 未完成订单找回：到账 / 可继续付 / 已失效 / 换账号 / 断网 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
const m = vi.hoisted(() => ({ check: vi.fn(), refresh: vi.fn(async () => ({})), toast: vi.fn(), action: vi.fn() }))
vi.mock('../../composables/domain/usePayment.js', () => ({ usePayment: () => ({ checkStatus: m.check }) }))
vi.mock('../../composables/domain/useEntitlement.js', () => ({ useEntitlement: () => ({ refresh: m.refresh }) }))
vi.mock('../../lib/toast.js', () => ({ toast: m.toast, toastWithAction: m.action }))
import { useAuthStore } from '../../stores/auth.js'
import { parseServerTime } from '../../composables/domain/useRedeem.js'
import {
  PENDING_ORDER_KEY, checkPendingOrderOnStart, lookupPendingOrder, rememberPendingOrder,
} from '../../composables/domain/pendingOrder.js'
import type { PaymentOrder } from '../../composables/domain/usePayment.js'

const mk = (o: Partial<PaymentOrder> = {}): PaymentOrder => ({
  orderId: 'o1', planId: 'plus_yearly', amountCents: 10800, channel: 'wechat', status: 'pending',
  qrCode: 'weixin://x', expiresAt: new Date(Date.now() + 600_000).toISOString(), ...o,
})
const login = (id: string) => { useAuthStore().user = { id } as never }
const saved = () => localStorage.getItem(PENDING_ORDER_KEY)

describe('未完成订单找回', () => {
  beforeEach(() => { vi.clearAllMocks(); localStorage.removeItem(PENDING_ORDER_KEY); login('u1') })

  it('没有记录不查单', async () => {
    expect(await lookupPendingOrder()).toBeNull()
    expect(m.check).not.toHaveBeenCalled()
  })
  it('已付款：清掉记录、刷新会员、提示一次', async () => {
    rememberPendingOrder(mk())
    m.check.mockResolvedValue(mk({ status: 'paid' }))
    await checkPendingOrderOnStart()
    expect(m.check).toHaveBeenCalledWith('o1', true)
    expect(m.refresh).toHaveBeenCalledTimes(1)
    expect(m.toast).toHaveBeenCalledTimes(1)
    expect(saved()).toBeNull()
  })
  it('还能付：启动时只提示一次，记录里不存二维码', async () => {
    rememberPendingOrder(mk())
    expect(saved()).not.toContain('weixin')
    m.check.mockImplementation(async () => mk())
    await checkPendingOrderOnStart()
    await checkPendingOrderOnStart()
    expect(m.action).toHaveBeenCalledTimes(1)
    expect((await lookupPendingOrder())?.state).toBe('payable')
  })
  it('支付宝订单补回收银台链接；非官方地址不补', async () => {
    rememberPendingOrder(mk())
    m.check.mockResolvedValueOnce(mk({ channel: 'alipay', qrCode: 'https://openapi.alipay.com/gateway.do?a=1' }))
    expect((await lookupPendingOrder())?.order.payUrl).toContain('openapi.alipay.com')
    m.check.mockResolvedValueOnce(mk({ channel: 'alipay', qrCode: 'https://evil.test/' }))
    expect((await lookupPendingOrder())?.order.payUrl).toBeUndefined()
  })
  it('已失效清掉；断网保留；换账号不查', async () => {
    rememberPendingOrder(mk())
    m.check.mockResolvedValueOnce(null)
    expect(await lookupPendingOrder()).toBeNull()
    expect(saved()).not.toBeNull()
    m.check.mockResolvedValueOnce(mk({ status: 'failed' }))
    expect(await lookupPendingOrder()).toBeNull()
    expect(saved()).toBeNull()
    rememberPendingOrder(mk())
    login('u2')
    m.check.mockClear()
    expect(await lookupPendingOrder()).toBeNull()
    expect(m.check).not.toHaveBeenCalled()
  })

  describe('从支付宝付完跳回（#payment_success）', () => {
    beforeEach(() => { vi.useFakeTimers(); history.replaceState(null, '', '/?out_trade_no=o1#payment_success') })
    afterEach(() => { vi.useRealTimers(); history.replaceState(null, '', '/') })

    it('先说正在确认，渠道稍后到账就提示成功，并清掉网址里的标记', async () => {
      rememberPendingOrder(mk())
      m.check.mockResolvedValueOnce(mk()).mockResolvedValueOnce(null).mockResolvedValue(mk({ status: 'paid' }))
      const p = checkPendingOrderOnStart()
      expect(location.href).not.toMatch(/payment_success|out_trade_no/)
      await vi.runAllTimersAsync()
      await p
      expect(m.toast.mock.calls.map((c) => c[0])).toEqual(['正在确认付款结果…', '支付成功，会员已到账'])
      expect(m.refresh).toHaveBeenCalledTimes(1)
      expect(m.action).not.toHaveBeenCalled()
      expect(m.check).toHaveBeenCalledTimes(3)
    })
    it('一直没到账：有限次数后说明还没收到结果，不说成功', async () => {
      rememberPendingOrder(mk())
      m.check.mockImplementation(async () => mk())
      const p = checkPendingOrderOnStart()
      await vi.runAllTimersAsync()
      await p
      expect(m.check.mock.calls.length).toBeLessThanOrEqual(6)
      expect(m.toast).toHaveBeenCalledTimes(1)
      expect(m.action).toHaveBeenCalledTimes(1)
      expect(m.action.mock.calls[0][0]).toContain('还没收到')
      expect(saved()).not.toBeNull()
    })
    it('断网一直查不到：同样给出说明，记录保留', async () => {
      rememberPendingOrder(mk())
      m.check.mockResolvedValue(null)
      const p = checkPendingOrderOnStart()
      await vi.runAllTimersAsync()
      await p
      expect(m.action).toHaveBeenCalledTimes(1)
      expect(saved()).not.toBeNull()
    })
    it('原页面已先确认、没有待查订单：只刷新会员，不凭网址宣布成功', async () => {
      await checkPendingOrderOnStart()
      expect(m.check).not.toHaveBeenCalled()
      expect(m.refresh).toHaveBeenCalledTimes(1)
      expect(m.toast).not.toHaveBeenCalled()
      expect(location.hash).toBe('')
    })
  })
})

it('兑换返回的时间转成 ISO，认不出原样返回', () => {
  expect(parseServerTime('2027-01-25 04:30:00 UTC')).toBe('2027-01-25T04:30:00Z')
  expect(parseServerTime('x')).toBe('x')
  expect(parseServerTime(undefined)).toBeUndefined()
})
