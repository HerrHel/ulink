/**
 * 支付宝渠道集成
 *
 * 支持产品能力：
 *   1. 电脑网站支付（alipay.trade.page.pay）—— FAST_INSTANT_TRADE_PAY
 *   2. 手机网站支付（alipay.trade.wap.pay）—— QUICK_WAP_PAY
 *   3. 统一查单（alipay.trade.query）
 *   4. 统一异步通知验签与解析
 *
 * 关键规则与签名要点：
 *   1. **金额单位是「元」的两位小数字符串**（如 "12.00"），不是分；
 *   2. 签名用 **RSA2（SHA256withRSA）**：
 *      - **请求加签**：参数字典序拼接，必须排除 sign，保留 sign_type（支付宝网关验签必须包含 sign_type）；
 *      - **回调验签**：参数字典序拼接，必须排除 sign 和 sign_type（符合支付宝异步通知规范）；
 *   3. 回调是 form-urlencoded，不是 JSON。
 *
 * 环境变量（未配置视为未开通）：
 *   ALIPAY_APP_ID         应用 APPID
 *   ALIPAY_PRIVATE_KEY    应用私钥（PEM，PKCS8）
 *   ALIPAY_PUBLIC_KEY     支付宝公钥（PEM，用于验签回调）
 *   ALIPAY_NOTIFY_URL     回调地址 https://ulink.ren/pay/notify/alipay
 *   ALIPAY_GATEWAY        可选，默认 https://openapi.alipay.com/gateway.do
 *                         沙箱用 https://openapi-sandbox.dl.alipaydev.com/gateway.do
 */

const { createSign, createVerify } = require('node:crypto')

function pem(raw) {
  const v = raw || ''
  return v.includes('\\n') ? v.replace(/\\n/g, '\n') : v
}

function privateKey() {
  return pem(process.env.ALIPAY_PRIVATE_KEY)
}

function alipayPublicKey() {
  return pem(process.env.ALIPAY_PUBLIC_KEY)
}

function gateway() {
  return process.env.ALIPAY_GATEWAY || 'https://openapi.alipay.com/gateway.do'
}

function isAlipayConfigured() {
  return Boolean(
    process.env.ALIPAY_APP_ID && process.env.ALIPAY_PRIVATE_KEY && process.env.ALIPAY_PUBLIC_KEY,
  )
}

/** 支付宝要求的时间格式：yyyy-MM-dd HH:mm:ss（东八区） */
function nowTimestamp() {
  const d = new Date(Date.now() + 8 * 3600 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return (
    `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ` +
    `${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())}`
  )
}

/** 分 → 元（两位小数字符串）。整数运算避免浮点误差。 */
function centsToYuan(cents) {
  if (!Number.isInteger(cents) || cents < 0) throw new Error('invalid_amount')
  const yuan = Math.floor(cents / 100)
  const fen = cents % 100
  return `${yuan}.${String(fen).padStart(2, '0')}`
}

/** 元（两位小数字符串）→ 分。用于回调金额核对。 */
function yuanToCents(yuan) {
  const s = String(yuan || '').trim()
  const m = /^(\d+)(?:\.(\d{1,2}))?$/.exec(s)
  if (!m) return null
  const intPart = Number(m[1])
  const fracPart = Number((m[2] || '').padEnd(2, '0'))
  return intPart * 100 + fracPart
}

/**
 * 请求待签名串：排除 sign 与空值（保留 sign_type）
 * ⚠️ 支付宝网关在 RSA2 下把请求参数中的 sign_type 算入待签名串中。
 */
function buildRequestSignContent(params) {
  return Object.keys(params)
    .filter((k) => k !== 'sign' && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&')
}

/**
 * 回调验签待签名串：排除 sign、sign_type 与空值
 * ⚠️ 支付宝异步通知官方规范明确要求排除 sign 与 sign_type。
 */
function buildVerifySignContent(params) {
  return Object.keys(params)
    .filter((k) => k !== 'sign' && k !== 'sign_type' && params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${params[k]}`)
    .join('&')
}

/** 保持历史接口兼容，默认同 buildVerifySignContent */
const buildSignContent = buildVerifySignContent

function signRSA2(content) {
  return createSign('RSA-SHA256').update(content, 'utf8').sign(privateKey(), 'base64')
}

/** 嵌入付款码边长（px），与前端二维码框内径一致 */
const EMBED_QR_WIDTH = 172

/**
 * 构造收银台跳转 URL（电脑网站支付与手机网站支付通用引擎）
 */
function buildCashierUrl({ method, productCode, outTradeNo, subject, totalCents, timeoutMinutes = 30, embedWidth }) {
  if (!isAlipayConfigured()) throw new Error('alipay_not_configured')

  const bizContent = {
    out_trade_no: outTradeNo,
    total_amount: centsToYuan(totalCents),
    subject: String(subject).slice(0, 256),
    product_code: productCode,
    timeout_express: `${Math.max(5, timeoutMinutes + 5)}m`,
    // 嵌入模式：页面只有一张真正的付款码，供收银台 iframe 直接显示
    ...(embedWidth ? { qr_pay_mode: '4', qrcode_width: embedWidth } : {}),
  }

  const params = {
    app_id: process.env.ALIPAY_APP_ID,
    method,
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: nowTimestamp(),
    version: '1.0',
    notify_url: process.env.ALIPAY_NOTIFY_URL,
    // 跳回地址写死：由请求指定的话，任何人都能让本商户签出跳往别处的付款链接
    // 嵌入模式不跳回：否则付完款整个应用会在小框里再打开一遍（到账由轮询负责）
    ...(embedWidth ? {} : { return_url: 'https://ulink.ren/#payment_success' }),
    biz_content: JSON.stringify(bizContent),
  }

  params.sign = signRSA2(buildRequestSignContent(params))
  return `${gateway()}?${new URLSearchParams(params).toString()}`
}

/**
 * 电脑网站支付（PC 跳转或扫码）
 * product_code: FAST_INSTANT_TRADE_PAY
 */
async function createPagePayOrder({ outTradeNo, subject, totalCents, timeoutMinutes = 30 }) {
  const base = {
    method: 'alipay.trade.page.pay',
    productCode: 'FAST_INSTANT_TRADE_PAY',
    outTradeNo,
    subject,
    totalCents,
    timeoutMinutes,
  }
  // qrCode 是可嵌入的付款码页面，不能再画成二维码：扫一个网址只会在手机上打开电脑收银台，还得再扫一次
  return { payUrl: buildCashierUrl(base), qrCode: buildCashierUrl({ ...base, embedWidth: EMBED_QR_WIDTH }) }
}

/**
 * 手机网站支付（H5 自动唤起支付宝 App）
 * product_code: QUICK_WAP_PAY
 */
async function createWapPayOrder({ outTradeNo, subject, totalCents, timeoutMinutes = 30 }) {
  const payUrl = buildCashierUrl({
    method: 'alipay.trade.wap.pay',
    productCode: 'QUICK_WAP_PAY',
    outTradeNo,
    subject,
    totalCents,
    timeoutMinutes,
  })
  return { payUrl, qrCode: payUrl }
}

/**
 * 统一支付下单入口
 */
async function createOrder({ outTradeNo, subject, totalCents, timeoutMinutes = 30, isMobile = false }) {
  if (isMobile) {
    return createWapPayOrder({ outTradeNo, subject, totalCents, timeoutMinutes })
  }
  return createPagePayOrder({ outTradeNo, subject, totalCents, timeoutMinutes })
}

/**
 * 兼容旧代码的预下单接口（直接导流到电脑网站支付，支持 PC 扫码/跳转）
 */
async function createPrecreateOrder({ outTradeNo, subject, totalCents, timeoutMinutes = 30 }) {
  return createPagePayOrder({ outTradeNo, subject, totalCents, timeoutMinutes })
}

/** 主动查单（统一交易查询接口，全产品线通用） */
async function queryOrder(outTradeNo) {
  if (!isAlipayConfigured()) throw new Error('alipay_not_configured')
  const params = {
    app_id: process.env.ALIPAY_APP_ID,
    method: 'alipay.trade.query',
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: nowTimestamp(),
    version: '1.0',
    biz_content: JSON.stringify({ out_trade_no: outTradeNo }),
  }
  params.sign = signRSA2(buildRequestSignContent(params))

  // 超时（2026-12-08 入口层审计）：原先无超时；超时抛错由调用方按「不确定是否已付」处理（保持 pending）
  const res = await fetch(gateway(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(Number(process.env.ALIPAY_API_TIMEOUT_MS || 10000)),
  })
  const json = await res.json()
  const node = json.alipay_trade_query_response || {}
  if (node.code !== '10000') {
    // 渠道没有这笔交易（用户没打开过收银台）＝必然未付款，可以关单；
    // 其余（系统繁忙 / 验签失败等）都不能说明没付款，抛错交给调用方保持 pending
    if (node.sub_code === 'ACQ.TRADE_NOT_EXIST') {
      return { tradeState: 'NOT_EXIST', channelOrderId: null, paidCents: null, raw: node }
    }
    const err = new Error('alipay_query_failed: ' + (node.sub_code || node.code || 'no_response'))
    err.code = node.sub_code || node.code || 'NO_RESPONSE'
    throw err
  }
  return {
    // WAIT_BUYER_PAY / TRADE_SUCCESS / TRADE_FINISHED / TRADE_CLOSED
    tradeState: node.trade_status === 'TRADE_SUCCESS' || node.trade_status === 'TRADE_FINISHED'
      ? 'SUCCESS'
      : node.trade_status,
    channelOrderId: node.trade_no || null,
    // 与回调同口径取订单总额（2026-12-26）：它等于我们下单的金额，差额是支付宝 / 平台补贴的优惠，不是少付。
    // 原先取 buyer_pay_amount，用了红包就小于订单额，回调丢失时查单补发会被 amount_mismatch 拒绝。
    paidCents: yuanToCents(node.total_amount),
    successTime: node.send_pay_date || null,
    raw: node,
  }
}

/** 退款最多连着请求两次（申请 + 查询），后台函数在等：比平时短，超时按「不确定」处理，可安全重试 */
const refundTimeout = (ms) => AbortSignal.timeout(Math.min(Number(process.env.ALIPAY_API_TIMEOUT_MS || 10000), ms))

/** status / gatewayCode 供上层分辨「没处理完」与「明确拒绝」：code 会被更细的 sub_code 盖掉 */
function refundError(prefix, node, status) {
  const err = new Error(`${prefix}: ` + (node.sub_msg || node.sub_code || node.code || 'no_response'))
  err.code = node.sub_code || node.code || 'NO_RESPONSE'
  err.gatewayCode = node.code
  err.status = status
  return err
}

/**
 * 申请退款（alipay.trade.refund，全额或部分）。
 * 同一 out_request_no 重复请求不会重复退钱；refund_amount 单位是「元」。
 * fund_change === 'Y' 才表示本次退款成功；'N' 可能是之前已用同一 out_request_no 退过，也可能没退成，
 * 必须再用 queryRefund 确认，不能当成功。
 */
async function refundOrder({ outTradeNo, refundCents, outRequestNo, reason }) {
  if (!isAlipayConfigured()) throw new Error('alipay_not_configured')
  const biz = {
    out_trade_no: outTradeNo,
    refund_amount: centsToYuan(refundCents),
    out_request_no: outRequestNo,
  }
  if (reason) biz.refund_reason = String(reason).slice(0, 256)
  const params = {
    app_id: process.env.ALIPAY_APP_ID,
    method: 'alipay.trade.refund',
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: nowTimestamp(),
    version: '1.0',
    biz_content: JSON.stringify(biz),
  }
  params.sign = signRSA2(buildRequestSignContent(params))

  const res = await fetch(gateway(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: new URLSearchParams(params).toString(),
    signal: refundTimeout(8000),
  })
  const json = await res.json()
  const node = json?.alipay_trade_refund_response || {}
  if (node.code !== '10000') {
    throw refundError('alipay_refund_failed', node, res.status)
  }
  return {
    refundId: node.trade_no || null,
    outRequestNo: outRequestNo,
    status: node.fund_change === 'Y' ? 'SUCCESS' : 'UNCONFIRMED',
    raw: node,
  }
}

/**
 * 查询退款结果（alipay.trade.fastpay.refund.query）。
 * 只有 refund_status === 'REFUND_SUCCESS' 才算退成；没返回该字段＝没收到请求或退款失败。
 */
async function queryRefund({ outTradeNo, outRequestNo }) {
  if (!isAlipayConfigured()) throw new Error('alipay_not_configured')
  const params = {
    app_id: process.env.ALIPAY_APP_ID,
    method: 'alipay.trade.fastpay.refund.query',
    format: 'JSON',
    charset: 'utf-8',
    sign_type: 'RSA2',
    timestamp: nowTimestamp(),
    version: '1.0',
    biz_content: JSON.stringify({ out_trade_no: outTradeNo, out_request_no: outRequestNo }),
  }
  params.sign = signRSA2(buildRequestSignContent(params))
  const res = await fetch(gateway(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded;charset=utf-8' },
    body: new URLSearchParams(params).toString(),
    signal: refundTimeout(5000),
  })
  const node = (await res.json())?.alipay_trade_fastpay_refund_query_response || {}
  if (node.code !== '10000') {
    throw refundError('alipay_refund_query_failed', node, res.status)
  }
  return { status: node.refund_status === 'REFUND_SUCCESS' ? 'SUCCESS' : 'UNCONFIRMED', raw: node }
}

/**
 * 验证回调签名。
 * @param {Record<string,string>} params 已 urldecode 的表单参数
 */
function verifyNotify(params) {
  const sign = params.sign
  if (!sign) return { ok: false, reason: 'missing_sign' }
  const key = alipayPublicKey()
  if (!key) return { ok: false, reason: 'no_public_key' }

  const content = buildVerifySignContent(params)
  try {
    const ok = createVerify('RSA-SHA256').update(content, 'utf8').verify(key, sign, 'base64')
    return ok ? { ok: true } : { ok: false, reason: 'signature_mismatch' }
  } catch (e) {
    return { ok: false, reason: `verify_error: ${e.message}` }
  }
}

/**
 * 解析支付成功回调。
 * ⚠️ 必须同时校验 `app_id` 与 `seller_id`（若配置了），否则可能被别家的合法通知刷到。
 */
function parsePaidNotify(params) {
  const verify = verifyNotify(params)
  if (!verify.ok) return { ok: false, reason: verify.reason }

  if (process.env.ALIPAY_APP_ID && params.app_id !== process.env.ALIPAY_APP_ID) {
    return { ok: false, reason: 'app_id_mismatch' }
  }
  if (params.trade_status !== 'TRADE_SUCCESS' && params.trade_status !== 'TRADE_FINISHED') {
    return { ok: false, reason: 'not_success', tradeStatus: params.trade_status }
  }

  return {
    ok: true,
    outTradeNo: params.out_trade_no,
    channelOrderId: params.trade_no || null,
    paidCents: yuanToCents(params.total_amount),
    buyerId: params.buyer_id || null,
    successTime: params.gmt_payment || null,
    raw: params,
  }
}

module.exports = {
  isAlipayConfigured,
  createPrecreateOrder,
  createPagePayOrder,
  createWapPayOrder,
  createOrder,
  queryOrder,
  refundOrder,
  queryRefund,
  verifyNotify,
  parsePaidNotify,
  centsToYuan,
  yuanToCents,
  buildSignContent,
  buildRequestSignContent,
  buildVerifySignContent,
}
