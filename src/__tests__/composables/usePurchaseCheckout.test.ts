/**
 * usePurchaseCheckout — 结算状态机回归锁
 * 覆盖：下单竞态（旧请求晚到不得覆盖新二维码 / 不得对旧订单开轮询）、
 * 倒计时到点 expired 自动翻转（不依赖 order 变化）、轮询终态（failed/过期）落到 expired、
 * paid → done、下单失败回调、open/dispose 作废在途。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ref } from 'vue'
import { usePurchaseCheckout } from '../../composables/domain/usePurchaseCheckout.js'
import type { PaymentOrder, PaymentError, PollHandlers } from '../../composables/domain/usePayment.js'

function order(id: string, expiresInMs = 60_000, base = Date.now()): PaymentOrder {
  return {
    orderId: id,
    planId: 'plus_yearly',
    amountCents: 10800,
    channel: 'wechat',
    status: 'pending',
    qrCode: 'qr:' + id,
    expiresAt: new Date(base + expiresInMs).toISOString(),
  }
}

function makePay() {
  const error = ref<PaymentError | null>(null)
  let lastHandlers: PollHandlers | undefined
  const pay = {
    error,
    create: vi.fn<(planId: string, channel: string) => Promise<PaymentOrder | null>>(),
    startPolling: vi.fn((h?: PollHandlers | ((o: PaymentOrder) => void)) => {
      lastHandlers = typeof h === 'function' ? { onPaid: h } : h
    }),
    restore: vi.fn(),
    stopPolling: vi.fn(),
    reset: vi.fn(),
  }
  return { pay, handlers: () => lastHandlers }
}

function deferred<T>() {
  let resolve!: (v: T) => void
  const promise = new Promise<T>((r) => (resolve = r))
  return { promise, resolve }
}

describe('usePurchaseCheckout', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  it('下单在途时切渠道：旧订单晚到被丢弃，只对新订单渲染二维码与轮询', async () => {
    const { pay } = makePay()
    const first = deferred<PaymentOrder | null>()
    const second = deferred<PaymentOrder | null>()
    pay.create.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const co = usePurchaseCheckout({ pay: pay as never, getPlanId: () => 'plus_yearly', renderQr: async (t) => 'img:' + t })

    const p1 = co.subscribe()
    const p2 = co.changeChannel('alipay')
    second.resolve(order('new'))
    await p2
    first.resolve(order('old'))
    await p1

    expect(co.qrDataUrl.value).toBe('img:qr:new')
    expect(pay.startPolling).toHaveBeenCalledTimes(1)
    expect(pay.create).toHaveBeenLastCalledWith('plus_yearly', 'alipay')
  })

  it('倒计时到点 expired 自动变 true（时间流逝驱动，不依赖订单变化）', async () => {
    const { pay } = makePay()
    pay.create.mockResolvedValue(order('o1', 3_000))
    const co = usePurchaseCheckout({ pay: pay as never, getPlanId: () => 'p', renderQr: async () => 'img' })
    await co.subscribe()
    expect(co.expired.value).toBe(false)
    vi.advanceTimersByTime(3_500)
    expect(co.expired.value).toBe(true)
    expect(co.countdown.value).toBe('00:00')
  })

  it('轮询终态（failed）落到 expired；paid 进入 done 并回调', async () => {
    const { pay, handlers } = makePay()
    pay.create.mockResolvedValue(order('o1'))
    const onPaid = vi.fn()
    const co = usePurchaseCheckout({ pay: pay as never, getPlanId: () => 'p', renderQr: async () => 'img', onPaid })
    await co.subscribe()
    handlers()!.onStop!('failed', null)
    expect(co.expired.value).toBe(true)

    // 重新创建：直接换新码，不退回套餐页
    pay.create.mockResolvedValue(order('o2'))
    await co.restart()
    expect(co.stage.value).toBe('paying')
    expect(co.expired.value).toBe(false)
    expect(pay.create).toHaveBeenCalledTimes(2)
    handlers()!.onPaid!(order('o2'))
    expect(co.stage.value).toBe('done')
    expect(onPaid).toHaveBeenCalledTimes(1)
  })

  it('旧轮询的回调在重新下单后失效（不会把新订单误判为已付 / 已失效）', async () => {
    const { pay, handlers } = makePay()
    pay.create.mockResolvedValue(order('o1'))
    const co = usePurchaseCheckout({ pay: pay as never, getPlanId: () => 'p', renderQr: async () => 'img' })
    await co.subscribe()
    const stale = handlers()!
    await co.changeChannel('alipay')
    stale.onPaid!(order('o1'))
    stale.onStop!('expired', null)
    expect(co.stage.value).toBe('paying')
    expect(co.expired.value).toBe(false)
  })

  it('下单失败：不渲染二维码，按 pay.error 回调', async () => {
    const { pay } = makePay()
    pay.create.mockImplementation(async () => {
      pay.error.value = 'unauthorized'
      return null
    })
    const onCreateFailed = vi.fn()
    const co = usePurchaseCheckout({ pay: pay as never, getPlanId: () => 'p', renderQr: async () => 'img', onCreateFailed })
    await co.subscribe()
    expect(co.qrDataUrl.value).toBe('')
    expect(onCreateFailed).toHaveBeenCalledWith('unauthorized')
    expect(pay.startPolling).not.toHaveBeenCalled()
  })

  it('接着付旧订单：不重新下单，按原渠道展示原二维码；失败通知 onDead，过期不通知', async () => {
    const { pay, handlers } = makePay()
    const onDead = vi.fn(); const onCreated = vi.fn()
    const co = usePurchaseCheckout({ pay: pay as never, getPlanId: () => 'p', renderQr: async (t) => 'img:' + t, onDead, onCreated })
    const o = { ...order('old'), channel: 'alipay' as const }
    await co.resume(o)
    expect(pay.create).not.toHaveBeenCalled()
    expect(onCreated).not.toHaveBeenCalled()
    expect(pay.restore).toHaveBeenCalledWith(o)
    expect([co.stage.value, co.selectedChannel.value, co.qrDataUrl.value]).toEqual(['paying', 'alipay', 'img:qr:old'])
    handlers()!.onStop!('expired', null)
    expect(onDead).not.toHaveBeenCalled()
    await co.resume(o)
    handlers()!.onStop!('failed', null)
    expect(onDead).toHaveBeenCalledTimes(1)
    co.dispose()
  })

  it('关闭（dispose）后在途下单结果被丢弃', async () => {
    const { pay } = makePay()
    const d = deferred<PaymentOrder | null>()
    pay.create.mockReturnValue(d.promise)
    const co = usePurchaseCheckout({ pay: pay as never, getPlanId: () => 'p', renderQr: async () => 'img' })
    const p = co.subscribe()
    co.dispose()
    d.resolve(order('late'))
    await p
    expect(co.qrDataUrl.value).toBe('')
    expect(pay.startPolling).not.toHaveBeenCalled()
  })

  it('可指定默认渠道（手机默认支付宝），不指定仍是微信', async () => {
    const { pay } = makePay()
    pay.create.mockResolvedValue(null)
    const deps = { pay: pay as never, getPlanId: () => 'p', renderQr: async () => 'img' }
    expect(usePurchaseCheckout(deps).selectedChannel.value).toBe('wechat')
    await usePurchaseCheckout({ ...deps, defaultChannel: 'alipay' }).subscribe()
    expect(pay.create).toHaveBeenCalledWith('p', 'alipay')
  })
})
