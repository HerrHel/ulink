/**
 * contracts/pay.ts — 支付云函数 ↔ 前端的请求/响应契约（唯一真源，零依赖）
 *
 * 前端：composables/domain/usePayment.ts 直接 import；
 * 云函数：scripts/build-fn-assets.mjs 派生为 cloudbase/functions/pay/pay-contract.js（CJS）。
 * 新增 action / 错误码 / 订单字段时只改这里，两端同时生效；CI 漂移守卫保证派生文件同步。
 *
 * 不用 Zod：云函数是独立部署单元，bundle 进 Zod 会让冷启动包体多几百 KB；
 * 契约足够小，手写窄化 + 单测覆盖即可。
 */

/**
 * 需要鉴权的 action 白名单（云函数路由与 handleAuthed 实现必须同此列表；
 * 曾漏 transactions/orders 导致「交易明细」永远 400 unknown_action）
 */
export const PAY_ACTIONS = ['create', 'status', 'plans', 'transactions', 'orders'] as const
export type PayAction = (typeof PAY_ACTIONS)[number]

export function isPayAction(v: unknown): v is PayAction {
  return typeof v === 'string' && (PAY_ACTIONS as readonly string[]).includes(v)
}

export const PAY_CHANNELS = ['wechat', 'alipay'] as const
export type PayChannel = (typeof PAY_CHANNELS)[number]

export const PAY_ORDER_STATUSES = ['pending', 'paid', 'failed', 'refunded'] as const
export type PayOrderStatus = (typeof PAY_ORDER_STATUSES)[number]

/**
 * 服务端可能回的全部错误码（`{ error: <code> }`）。
 * 新增服务端错误码必须先加进这里，否则前端会落到兜底文案。
 */
export const PAY_SERVER_ERRORS = [
  'unauthorized',
  'invalid_params',
  'channel_not_configured',
  'rate_limited',
  'temporarily_unavailable',
  'create_failed',
  'plan_not_found',
  'plan_not_payable',
  'already_permanent',
  'account_banned',
  'order_not_found',
  'order_attach_failed',
  'channel_error',
  'not_configured',
  'origin_not_allowed',
  'method_not_allowed',
  'invalid_json',
  'body_too_large',
  'unknown_action',
  'internal_error',
] as const
export type PayServerError = (typeof PAY_SERVER_ERRORS)[number]

/** 前端展示层错误枚举（一一对应 i18n `purchase.error.<code>`） */
export type PaymentError =
  | 'not_configured' // 后端/函数未配置
  | 'channel_not_configured' // 该渠道商户号还没配
  | 'unauthorized' // 未登录 / token 失效
  | 'rate_limited'
  | 'plan_not_payable'
  | 'already_permanent' // 永久会员无需再购买
  | 'account_banned' // 账号被限制，不能购买
  | 'plan_not_found'
  | 'order_not_found'
  | 'channel_error'
  | 'temporarily_unavailable' // 服务端依赖（DB / 落单）暂时故障，可重试
  | 'network'
  | 'unknown'

/** 订单线上形态（create 直接平铺在响应体；status 放在 `order` 字段） */
export interface PayOrderWire {
  orderId?: string
  planId?: string
  amountCents?: number
  channel?: string
  status?: string
  qrCode?: string | null
  payUrl?: string | null
  expiresAt?: string | null
}

export interface PaymentOrder {
  orderId: string
  planId: string
  amountCents: number
  channel: PayChannel
  status: PayOrderStatus
  qrCode: string | null
  payUrl?: string | null
  expiresAt: string | null
}

/**
 * 支付宝电脑端的 qrCode 是「可嵌入的付款码页面」网址（qr_pay_mode=4），要放进 iframe 直接显示；
 * 旧订单与手机端仍是普通网址，按二维码展示。只认支付宝网关，别的地址一律不嵌入。
 */
export function isAlipayEmbedUrl(url: string | null | undefined): url is string {
  return !!url && url.startsWith('https://openapi.alipay.com/gateway.do?') && url.includes('qr_pay_mode')
}

export function isPayChannel(v: unknown): v is PayChannel {
  return typeof v === 'string' && (PAY_CHANNELS as readonly string[]).includes(v)
}

function isOrderStatus(v: unknown): v is PayOrderStatus {
  return typeof v === 'string' && (PAY_ORDER_STATUSES as readonly string[]).includes(v)
}

/** 线上订单 → 前端订单；缺 orderId 视为无效 */
export function normalizeOrder(raw: PayOrderWire | undefined | null): PaymentOrder | null {
  if (!raw?.orderId) return null
  return {
    orderId: raw.orderId,
    planId: raw.planId || '',
    amountCents: typeof raw.amountCents === 'number' ? raw.amountCents : 0,
    channel: raw.channel === 'alipay' ? 'alipay' : 'wechat',
    // 未知状态按 pending 处理：前端只在 paid 时发货提示，宁可多轮询一次也不误判成功/失败
    status: isOrderStatus(raw.status) ? raw.status : 'pending',
    qrCode: raw.qrCode ?? null,
    payUrl: raw.payUrl ?? null,
    expiresAt: raw.expiresAt ?? null,
  }
}

/**
 * 服务端错误码 + HTTP 状态 → 前端展示枚举。
 * 收口前前端自带一份映射，把 503 一律当「未配置」、把 400 invalid_params / 500 当「网络异常」，
 * 用户看到的原因与实际不符（落单失败却提示「支付服务未配置」）。
 */
export function toPaymentError(code: string | undefined, status: number): PaymentError {
  if (status === 401 || code === 'unauthorized') return 'unauthorized'
  if (status === 429 || code === 'rate_limited') return 'rate_limited'
  switch (code) {
    case 'channel_not_configured':
    case 'not_configured':
    case 'plan_not_payable':
    case 'already_permanent':
    case 'account_banned':
    case 'plan_not_found':
    case 'order_not_found':
    case 'channel_error':
    case 'temporarily_unavailable':
      return code
    case 'order_attach_failed':
      return 'temporarily_unavailable'
    case 'invalid_params':
    case 'create_failed':
    case 'unknown_action':
    case 'invalid_json':
    case 'body_too_large':
    case 'internal_error':
    case 'origin_not_allowed':
    case 'method_not_allowed':
      return 'unknown'
  }
  if (status === 502) return 'channel_error'
  if (status === 503) return 'temporarily_unavailable'
  if (status >= 500) return 'unknown'
  return 'network'
}

// ── 请求体窄化（云函数入口用；前端构造请求体时同样以此为准） ──

export interface CreateOrderRequest {
  planId: string
  channel: PayChannel
  isMobile: boolean
  returnUrl?: string
}

export interface StatusRequest {
  orderId: string
  sync: boolean
}

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: 'invalid_params' }

export function parseCreateOrderRequest(body: Record<string, unknown>): ParseResult<CreateOrderRequest> {
  const planId = typeof body.planId === 'string' ? body.planId.trim() : ''
  const channel = typeof body.channel === 'string' ? body.channel.trim() : ''
  if (!planId || !isPayChannel(channel)) return { ok: false, error: 'invalid_params' }
  return {
    ok: true,
    value: {
      planId,
      channel,
      isMobile: Boolean(body.isMobile),
      returnUrl: typeof body.returnUrl === 'string' ? body.returnUrl : undefined,
    },
  }
}

export function parseStatusRequest(body: Record<string, unknown>): ParseResult<StatusRequest> {
  const orderId = typeof body.orderId === 'string' ? body.orderId.trim() : ''
  if (!orderId) return { ok: false, error: 'invalid_params' }
  return { ok: true, value: { orderId, sync: body.sync === true } }
}
