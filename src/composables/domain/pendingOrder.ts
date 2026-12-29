/**
 * pendingOrder —— 刷新 / 关页 / 跳去支付宝后，找回未完成的订单
 *
 * 下单成功时在本机记下订单号；再次打开应用或收银台时先查单（服务端会顺带问渠道）：
 * 已付款 → 刷新会员并提示；还能付 → 让用户接着付；已失效 → 清掉记录。
 * 只记订单号，不记二维码与付款链接。真正的补发货由服务端定时对账兜底，这里只管让用户看得见。
 */
import { safeGetItem, safeRemoveItem, safeSetItem } from '../../lib/storageSafe.js'
import { toast, toastWithAction } from '../../lib/toast.js'
import { t } from '../../i18n/index.js'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'
import { useEntitlement } from './useEntitlement.js'
import { usePayment, type PaymentOrder } from './usePayment.js'

/** 随账号走（已登记在 dataOwner 的 ACCOUNT_SCOPED_KEYS）；App.vue 启动时按同名键判断要不要加载本模块 */
export const PENDING_ORDER_KEY = 'lv_pay_pending'
/** 过期超过一天的记录不再查：服务端对账早已有结论 */
const KEEP_AFTER_EXPIRY_MS = 86_400_000

interface PendingRecord { orderId: string; uid: string; expiresAt: number; noted?: boolean }

function read(uid: string): PendingRecord | null {
  try {
    const r = JSON.parse(safeGetItem(PENDING_ORDER_KEY) || 'null') as PendingRecord | null
    if (!r) return null
    if (typeof r.orderId === 'string' && r.uid === uid && Date.now() < r.expiresAt + KEEP_AFTER_EXPIRY_MS) return r
  } catch { /* 坏记录按没有处理 */ }
  safeRemoveItem(PENDING_ORDER_KEY)
  return null
}

export function rememberPendingOrder(order: PaymentOrder): void {
  const uid = useAuthStore().user?.id
  if (!uid) return
  const at = order.expiresAt ? new Date(order.expiresAt).getTime() : NaN
  const rec: PendingRecord = { orderId: order.orderId, uid, expiresAt: Number.isFinite(at) ? at : Date.now() + 30 * 60_000 }
  safeSetItem(PENDING_ORDER_KEY, JSON.stringify(rec))
}

export function forgetPendingOrder(): void {
  safeRemoveItem(PENDING_ORDER_KEY)
}

/** 查记下的订单：paid = 已到账；payable = 还能接着付；没有、已失效或暂时查不到都返回 null */
export async function lookupPendingOrder(): Promise<{ state: 'paid' | 'payable'; order: PaymentOrder } | null> {
  const uid = useAuthStore().user?.id
  const rec = uid ? read(uid) : null
  if (!rec) return null
  const order = await usePayment().checkStatus(rec.orderId, true)
  // 查不到（断网等）保留记录下次再查；等待期间换了账号或又下了新单，结果作废
  if (!order || useAuthStore().user?.id !== uid || read(rec.uid)?.orderId !== rec.orderId) return null
  if (order.status === 'paid') {
    forgetPendingOrder()
    return { state: 'paid', order }
  }
  if (order.status !== 'pending') {
    forgetPendingOrder()
    return null
  }
  if (Date.now() >= rec.expiresAt || !order.qrCode) return null
  // 查单接口不单独返回付款链接；支付宝的二维码内容就是收银台链接
  if (order.channel === 'alipay' && !order.payUrl && order.qrCode.startsWith('https://openapi.alipay.com/')) {
    order.payUrl = order.qrCode
  }
  return { state: 'payable', order }
}

/** 付完跳回后的查单间隔：渠道结果常晚几秒 */
const RETURN_CHECK_DELAYS_MS = [0, 2000, 3000, 5000, 8000]
let confirming = false

/** 从支付宝付完跳回：网址只说明「回来了」，是否到账一律以查单为准 */
async function confirmPaymentReturn(): Promise<void> {
  history.replaceState(null, '', location.origin + location.pathname)
  const uid = useAuthStore().user?.id || ''
  if (!read(uid)) {
    // 原来的页面已先确认到账，这里只把会员状态刷新一下
    await useEntitlement().refresh().catch(() => {})
    return
  }
  toast(t('purchase.pending.confirming'))
  for (const ms of RETURN_CHECK_DELAYS_MS) {
    if (ms) await new Promise((r) => setTimeout(r, ms))
    const found = await lookupPendingOrder()
    const rec = read(useAuthStore().user?.id || '')
    if (found?.state === 'paid' || !rec) {
      await useEntitlement().refresh().catch(() => {})
      if (found?.state === 'paid') toast(t('purchase.pending.paidToast'))
      return
    }
  }
  toastWithAction(t('purchase.pending.unconfirmed'), t('purchase.pending.view'), () => useUIStore().openPurchase())
}

/** 应用启动 / 登录后调用：到账则提示并刷新会员；还能付则提示一次，点了打开收银台 */
export async function checkPendingOrderOnStart(): Promise<void> {
  if (confirming) return
  if (location.hash.includes('payment_success')) {
    confirming = true
    try {
      await confirmPaymentReturn()
    } finally {
      confirming = false
    }
    return
  }
  const found = await lookupPendingOrder()
  if (!found) return
  if (found.state === 'paid') {
    await useEntitlement().refresh().catch(() => {})
    toast(t('purchase.pending.paidToast'))
    return
  }
  const rec = read(useAuthStore().user?.id || '')
  if (!rec || rec.noted) return
  safeSetItem(PENDING_ORDER_KEY, JSON.stringify({ ...rec, noted: true }))
  toastWithAction(t('purchase.pending.toast'), t('purchase.pending.resume'), () => useUIStore().openPurchase())
}
