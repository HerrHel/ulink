/**
 * usePurchaseCheckout — 购买弹窗的结算状态机（自 PurchaseModal.vue 抽出）
 *
 * 状态（stage）：
 *   select ──subscribe()──▶ paying ──轮询 paid──▶ done
 *     ▲                       │
 *     └──backToSelect()───────┘（保留在途订单的轮询：用户扫完码再点返回，仍能收到到账）
 *
 * paying 内部子态由 pay.creating / pay.error / qrDataUrl / expired 组合表达（模板沿用原判定顺序）。
 *
 * 修掉的三个隐含问题（原实现散落在组件里，重构时极易踩到）：
 *   1. **下单竞态**：下单在途时切渠道 / 返回 / 关闭，旧请求晚到会覆盖新二维码并对旧订单开轮询。
 *      现在每次下单领一个 attempt 序号，await 回来后序号不是最新即整体丢弃。
 *   2. **过期不刷新**：原模板用 usePayment.expired（computed 里读 Date.now()，时间流逝不触发重算），
 *      倒计时走到 00:00 时「二维码已失效 / 重新创建」不出现。现在 expired 由倒计时 tick 驱动。
 *   3. **终态无反馈**：轮询碰到 failed / refunded / 过期只是静默停止，界面一直「等待扫码」。
 *      现在统一落到 expired=true（提示重新创建订单）。
 */
import { onBeforeUnmount, getCurrentInstance, ref, readonly } from 'vue'
import type { PaymentChannel, PaymentError, PaymentOrder, PollHandlers, usePayment } from './usePayment.js'

export type CheckoutStage = 'select' | 'paying' | 'done'

type PaymentApi = Pick<
  ReturnType<typeof usePayment>,
  'create' | 'restore' | 'startPolling' | 'stopPolling' | 'reset' | 'error'
>

export interface PurchaseCheckoutDeps {
  pay: PaymentApi
  /** 当前选中的套餐 id（下单时读取） */
  getPlanId: () => string
  /** 二维码渲染（默认由调用方注入 QRCode.toDataURL，便于测试替换） */
  renderQr: (text: string) => Promise<string>
  /** 下单失败（error 已写入 pay.error）：由调用方决定 toast / 唤起登录 */
  onCreateFailed?: (error: PaymentError) => void
  /** 下单成功（用于记住未完成订单） */
  onCreated?: (order: PaymentOrder) => void
  /** 订单已不可支付（失败 / 退款）；到点过期不触发，最后一刻可能已付款 */
  onDead?: () => void
  /** 支付成功 */
  onPaid?: (order: PaymentOrder) => void
  /** 默认渠道（缺省微信；手机上微信扫码付不了，由调用方改成支付宝） */
  defaultChannel?: PaymentChannel
  /** 可注入时钟（测试用） */
  now?: () => number
}

/** 订单默认有效期（服务端未给 expiresAt 时的兜底，与 pay 函数 ORDER_TTL_MIN 一致） */
const DEFAULT_TTL_MS = 30 * 60_000

export function usePurchaseCheckout(deps: PurchaseCheckoutDeps) {
  const { pay } = deps
  const now = deps.now ?? (() => Date.now())

  const stage = ref<CheckoutStage>('select')
  const selectedChannel = ref<PaymentChannel>(deps.defaultChannel ?? 'wechat')
  const qrDataUrl = ref('')
  const countdown = ref('')
  const expired = ref(false)

  /** 下单序号：只有最新一次下单的结果允许落地 */
  let attempt = 0
  let countdownTimer: ReturnType<typeof setInterval> | null = null

  function stopCountdown() {
    if (countdownTimer !== null) {
      clearInterval(countdownTimer)
      countdownTimer = null
    }
  }

  function startCountdown(expiresAt: string | null) {
    stopCountdown()
    const parsed = expiresAt ? new Date(expiresAt).getTime() : NaN
    const deadline = Number.isFinite(parsed) ? parsed : now() + DEFAULT_TTL_MS
    const tick = () => {
      const left = deadline - now()
      if (left <= 0) {
        countdown.value = '00:00'
        expired.value = true
        stopCountdown()
        return
      }
      const m = Math.floor(left / 60000)
      const s = Math.floor((left % 60000) / 1000)
      countdown.value = `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`
    }
    tick()
    if (!expired.value) countdownTimer = setInterval(tick, 1000)
  }

  /** 作废在途下单与计时（不清订单数据；reset 由调用方决定） */
  function cancelInFlight() {
    attempt++
    pay.stopPolling()
    stopCountdown()
  }

  /** 以当前套餐 + 渠道下单；过期的结果直接丢弃 */
  async function submit(): Promise<void> {
    const my = ++attempt
    qrDataUrl.value = ''
    expired.value = false
    stopCountdown()
    pay.stopPolling()

    const order = await pay.create(deps.getPlanId(), selectedChannel.value)
    if (my !== attempt) return
    if (!order?.qrCode) {
      const err = pay.error.value
      if (err) deps.onCreateFailed?.(err)
      return
    }
    deps.onCreated?.(order)
    await present(my, order)
  }

  /** 展示二维码并开始倒计时与轮询 */
  async function present(my: number, order: PaymentOrder): Promise<void> {
    const dataUrl = await deps.renderQr(order.qrCode || '')
    if (my !== attempt) return
    qrDataUrl.value = dataUrl
    startCountdown(order.expiresAt)

    const handlers: PollHandlers = {
      onPaid: (paid) => {
        if (my !== attempt) return
        stopCountdown()
        stage.value = 'done'
        deps.onPaid?.(paid)
      },
      onStop: (reason) => {
        if (my !== attempt) return
        if (reason !== 'expired') deps.onDead?.()
        // failed / refunded / 过期：订单已不可支付，提示重新创建
        stopCountdown()
        expired.value = true
      },
    }
    pay.startPolling(handlers)
  }

  /** 接着付之前没付完的订单，不重新下单 */
  async function resume(order: PaymentOrder): Promise<void> {
    cancelInFlight()
    const my = attempt
    qrDataUrl.value = ''
    expired.value = false
    selectedChannel.value = order.channel
    pay.restore(order)
    stage.value = 'paying'
    await present(my, order)
  }

  /** 从套餐卡片直接订阅 */
  async function subscribe(): Promise<void> {
    stage.value = 'paying'
    await submit()
  }

  /** 支付中切换渠道：按新渠道重新下单（同渠道忽略） */
  async function changeChannel(channel: PaymentChannel): Promise<void> {
    if (selectedChannel.value === channel) return
    selectedChannel.value = channel
    await submit()
  }

  /** 返回修改方案：保留在途订单轮询（扫码后返回仍能到账） */
  function backToSelect() {
    stage.value = 'select'
  }

  /** 过期后重新创建：按原套餐与渠道直接换新码，不退回选择页 */
  async function restart(): Promise<void> {
    pay.reset()
    await submit()
  }

  /** 弹窗打开：一切从头开始 */
  function open() {
    cancelInFlight()
    pay.reset()
    qrDataUrl.value = ''
    expired.value = false
    countdown.value = ''
    stage.value = 'select'
  }

  /** 弹窗关闭 / 隐藏：停掉一切在途任务 */
  function dispose() {
    cancelInFlight()
  }

  if (getCurrentInstance()) onBeforeUnmount(dispose)

  return {
    stage,
    selectedChannel,
    qrDataUrl: readonly(qrDataUrl),
    countdown: readonly(countdown),
    expired: readonly(expired),
    submit,
    resume,
    subscribe,
    changeChannel,
    backToSelect,
    restart,
    open,
    dispose,
  }
}
