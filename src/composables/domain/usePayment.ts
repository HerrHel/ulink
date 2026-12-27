/**
 * usePayment —— 支付下单 / 查单 / 轮询
 *
 * 与 `useRedeem` 同款调用方式（CloudBase 云函数 + Bearer token），
 * 保证鉴权与错误处理风格一致。
 *
 * 约定：
 *   · 金额一律以**服务端返回**为准（`amountCents`），前端只做展示，不参与计算；
 *   · 通道未配置时后端回 503 `channel_not_configured`，前端应展示「即将开放」而非报错；
 *   · 轮询采用 2s 起、指数退避到 10s，到 `expiresAt` 即停（避免用户关掉页面还在跑请求）。
 */

import { ref, computed, readonly, onBeforeUnmount, getCurrentInstance } from 'vue'
import { edgeFnUrl } from '../../lib/cloudbase.js'
import { getApiToken } from '../../lib/authDriver.js'
import { getCachedPlans } from './usePurchasePlans.js'
import { isPhoneBrowser } from '../../lib/payDevice.js'

import {
  normalizeOrder,
  toPaymentError,
  type PayChannel,
  type PayOrderStatus,
  type PayOrderWire,
  type PaymentError,
  type PaymentOrder,
} from '../../contracts/pay.js'

// 契约类型的历史导出名（PurchaseModal / 测试沿用）
export type PaymentChannel = PayChannel
export type PaymentStatus = PayOrderStatus
export type { PaymentOrder, PaymentError }

/** 轮询终止原因：paid 之外的终态都要告诉调用方，避免界面停在「等待扫码」 */
export type PollStopReason = 'failed' | 'refunded' | 'expired'

export interface PollHandlers {
  onPaid?: (o: PaymentOrder) => void
  onStop?: (reason: PollStopReason, o: PaymentOrder | null) => void
}

async function currentToken(): Promise<string> {
  return getApiToken()
}

export function usePayment() {
  const creating = ref(false)
  const checking = ref(false)
  const polling = ref(false)
  const error = ref<PaymentError | null>(null)
  const order = ref<PaymentOrder | null>(null)

  const isPaid = computed(() => order.value?.status === 'paid')
  /**
   * ⚠️ 只在 order 变化时重算：Date.now() 不是响应式依赖，时间流逝不会让它翻成 true。
   * 需要「到点自动失效」的界面请用 usePurchaseCheckout.expired（由倒计时驱动）。
   */
  const expired = computed(() => {
    const at = order.value?.expiresAt
    if (!at) return false
    const t = new Date(at).getTime()
    return Number.isFinite(t) && t < Date.now()
  })

  let pollTimer: ReturnType<typeof setTimeout> | null = null
  /** 当前轮询挂的「切回页面」监听，停止轮询时一并摘掉 */
  let onVisible: (() => void) | null = null

  function stopPolling() {
    if (pollTimer !== null) {
      clearTimeout(pollTimer)
      pollTimer = null
    }
    if (onVisible) {
      document.removeEventListener('visibilitychange', onVisible)
      onVisible = null
    }
    polling.value = false
  }

  function reset() {
    stopPolling()
    order.value = null
    error.value = null
    creating.value = false
    checking.value = false
  }

  /** 接着付一笔已有的订单（刷新后找回的未完成订单） */
  function restore(o: PaymentOrder) {
    stopPolling()
    error.value = null
    order.value = o
  }

  /** 下单：返回订单（含二维码），失败返回 null 并设置 error */
  async function create(planId: string, channel: PaymentChannel): Promise<PaymentOrder | null> {
    error.value = null

    // 演示模式：仅开发环境可用（?test_pay=1）。
    // 生产构建中 import.meta.env.DEV 恒为 false，避免线上出现「可伪造的支付成功流程」——
    // 虽然前端 mock 不会真实发放权益，但安全评估与渗透测试会把生产环境的测试后门列为问题。
    const isTestParam =
      import.meta.env.DEV && typeof window !== 'undefined' && window.location.search.includes('test_pay=1')
    if (isTestParam) {
      creating.value = true
      try {
        await new Promise((r) => setTimeout(r, 300))
        const now = Date.now()
        const mockOrder: PaymentOrder = {
          orderId: 'test_ord_' + now,
          planId,
          // 演示模式金额也从套餐表取，避免 mock 里写死数字与真实价脱节
          amountCents: getCachedPlans().find((p) => p.planId === planId)?.priceCents ?? 0,
          channel,
          status: 'pending',
          qrCode: 'https://ulink.ren/pay/test?channel=' + channel + '&t=' + now,
          expiresAt: new Date(now + 30 * 60000).toISOString(),
        }
        order.value = mockOrder
        return mockOrder
      } finally {
        creating.value = false
      }
    }

    const endpoint = edgeFnUrl('pay')
    if (!endpoint) {
      error.value = 'not_configured'
      return null
    }
    const token = await currentToken()
    if (!token) {
      error.value = 'unauthorized'
      return null
    }

    creating.value = true
    try {
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 8000)
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'create', planId, channel, isMobile: isPhoneBrowser() }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timer))
      const body = (await res.json().catch(() => ({}))) as PayOrderWire & { error?: string; ok?: boolean }
      if (!res.ok || body.ok !== true) {
        error.value = toPaymentError(body.error, res.status)
        return null
      }
      const o = normalizeOrder(body)
      order.value = o
      return o
    } catch {
      error.value = 'network'
      return null
    } finally {
      creating.value = false
    }
  }

  /** 查单（sync=true 时后端会主动查渠道，用于回调延迟的兜底） */
  async function checkStatus(orderId: string, sync = false): Promise<PaymentOrder | null> {
    if (orderId.startsWith('test_ord_')) {
      return order.value
    }
    const endpoint = edgeFnUrl('pay')
    if (!endpoint) return null
    const token = await currentToken()
    if (!token) return null

    checking.value = true
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'status', orderId, sync }),
        signal: controller.signal,
      }).finally(() => clearTimeout(timer))
      const body = (await res.json().catch(() => ({}))) as {
        ok?: boolean
        order?: PayOrderWire
        error?: string
      }
      if (!res.ok || body.ok !== true) return null
      const o = normalizeOrder(body.order)
      if (o && (!order.value || order.value.orderId === o.orderId)) order.value = o
      return o
    } catch {
      return null
    } finally {
      clearTimeout(timer)
      checking.value = false
    }
  }

  /**
   * 开始轮询直到 paid / failed / 过期 / 主动停止。
   * 间隔 2s 起，每次 ×1.5，上限 10s；每第 3 次带 sync=true（避免频繁打渠道查单接口）。
   * 手机去支付宝付款时本页在后台、定时器会被系统暂停，所以切回来立即向渠道查一次；
   * 到期时也先查一次再判过期，避免最后一刻付了款却显示失效。
   */
  function startPolling(handlers?: PollHandlers | ((o: PaymentOrder) => void)): void {
    // 兼容旧签名 startPolling(onPaid)
    const { onPaid, onStop } = typeof handlers === 'function' ? { onPaid: handlers, onStop: undefined } : handlers || {}
    const current = order.value
    if (!current) return
    stopPolling()
    polling.value = true

    let delay = 2000
    let ticks = 0
    const parsedExp = current.expiresAt ? new Date(current.expiresAt).getTime() : NaN
    const deadline = Number.isFinite(parsedExp) ? parsedExp : Date.now() + 30 * 60000

    let inFlight = false
    let again = false

    const tick = async (sync = false) => {
      pollTimer = null
      const last = Date.now() > deadline
      ticks += 1
      inFlight = true
      const o = await checkStatus(current.orderId, sync || last || ticks % 3 === 0)
      inFlight = false
      // 查单期间已停止，或已换成另一轮轮询
      if (onVisible !== wake) return
      if (o?.status === 'paid') {
        stopPolling()
        onPaid?.(o)
        return
      }
      if (o?.status === 'failed' || o?.status === 'refunded') {
        stopPolling()
        onStop?.(o.status, o)
        return
      }
      if (last) {
        stopPolling()
        onStop?.('expired', order.value)
        return
      }
      if (again) {
        again = false
        void tick(true)
        return
      }
      delay = Math.min(Math.round(delay * 1.5), 10000)
      pollTimer = setTimeout(() => void tick(), delay)
    }

    const wake = () => {
      if (document.visibilityState !== 'visible') return
      if (inFlight) {
        again = true
        return
      }
      if (pollTimer !== null) clearTimeout(pollTimer)
      delay = 2000
      void tick(true)
    }
    onVisible = wake
    document.addEventListener('visibilitychange', wake)

    pollTimer = setTimeout(() => void tick(), delay)
  }

  if (getCurrentInstance()) {
    onBeforeUnmount(() => {
      stopPolling()
    })
  }

  return {
    creating: readonly(creating),
    checking: readonly(checking),
    polling: readonly(polling),
    error: readonly(error),
    order: readonly(order),
    isPaid,
    expired,
    create,
    restore,
    checkStatus,
    startPolling,
    stopPolling,
    reset,
  }
}
