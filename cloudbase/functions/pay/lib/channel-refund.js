/**
 * 原路退款：线上后台（经 pay 的 /internal/refund）与本机管理页（scripts/admin/channel-refund.mjs）共用。
 *
 * 退款单号由调用方给出，渠道按它去重，同一单号重试不会重复退钱。
 * 只有渠道确认退成或受理才算数，其余一律抛错，调用方不得登记（登记会扣会员）。
 */
const wxpay = require('./wxpay.js')
const alipay = require('./alipay.js')

const NOT_DONE = {
  CLOSED: '微信返回「退款关闭」，钱没有退，会员未变动。请到微信商户平台处理，退成后再点「登记退款」',
  ABNORMAL: '微信返回「退款异常」（常见于付款银行卡已注销），钱没有退到用户手里，会员未变动。请到微信商户平台处理，退成后再点「登记退款」',
  UNCONFIRMED: '支付宝还没有确认退款成功，会员未变动。请过十几秒再试一次，不会重复退钱',
}
const notDone = (status) => Object.assign(new Error(NOT_DONE[status] || `渠道返回了不认识的退款状态（${status || '空'}），会员未变动。请到商户平台核对`), { code: `REFUND_${status || 'UNKNOWN'}` })

const UNSURE = '没有收到渠道的明确回复，不确定是否已退。请再试一次，不会重复退钱'
/** 渠道自己也没处理完的错误码：钱可能已退，不能说成「拒绝」。支付宝网关码 20000（服务不可用）另由 gatewayCode 判断 */
const BUSY = new Set(['SYSTEM_ERROR', 'FREQUENCY_LIMITED', 'ACQ.SYSTEM_ERROR', 'NO_RESPONSE'])

/** 渠道报错 → 给管理员看的说明；认不出的一律按「不确定」处理 */
function explainRefundError(e) {
  const m = String(e?.message || '')
  if (String(e?.code || '').startsWith('REFUND_')) return m
  if (m.startsWith('channel_not_configured')) return '支付服务没有配置该渠道的商户密钥，没有退款'
  if (m.startsWith('channel_not_refundable')) return '只有微信 / 支付宝订单可以原路退款'
  if (e?.status >= 500 || e?.status === 429 || e?.gatewayCode === '20000' || BUSY.has(e?.code)) return UNSURE
  if (m.startsWith('wxpay_api_error')) return `微信退款接口拒绝：${m.replace('wxpay_api_error: ', '')}。如果已在商户平台退过，请用「登记退款」`
  if (m.startsWith('alipay_refund_failed')) return `支付宝退款接口拒绝：${m.replace('alipay_refund_failed: ', '')}。如果已在商户平台退过，请用「登记退款」`
  if (m.startsWith('alipay_refund_query_failed')) return '没查到支付宝的退款结果，会员未变动。请再试一次，不会重复退钱'
  return UNSURE
}

/** @returns {Promise<{ refundId: string|null, outRefundNo: string, status: string|null }>} */
async function refundToChannel({ channel, orderId, transactionId, totalCents, refundCents, outRefundNo, reason }) {
  if (channel === 'wechat') {
    if (!wxpay.isWxpayConfigured()) throw new Error('channel_not_configured: WXPAY_*')
    const r = await wxpay.createRefund({ outTradeNo: orderId, transactionId, refundCents, totalCents, outRefundNo, reason })
    // CLOSED＝没退；ABNORMAL＝退到用户银行卡失败，钱没到用户手里：都不能登记
    if (r.status !== 'SUCCESS' && r.status !== 'PROCESSING') throw notDone(r.status)
    return r
  }
  if (channel === 'alipay') {
    if (!alipay.isAlipayConfigured()) throw new Error('channel_not_configured: ALIPAY_*')
    const r = await alipay.refundOrder({ outTradeNo: orderId, refundCents, outRequestNo: outRefundNo, reason })
    if (r.status !== 'SUCCESS') {
      const checked = await alipay.queryRefund({ outTradeNo: orderId, outRequestNo: outRefundNo })
      if (checked.status !== 'SUCCESS') throw notDone('UNCONFIRMED')
    }
    return { refundId: r.refundId, outRefundNo, status: 'SUCCESS' }
  }
  throw new Error('channel_not_refundable')
}

/**
 * 线上后台的一笔退款：金额、渠道都从数据库里管理员刚确认过的记录取，不信任请求内容。
 * 退成后就地登记，后台函数等不到回复也不影响结果。
 */
async function runRefund(rpc, refundNo) {
  const t = await rpc('admin_refund_target', { p_refund_no: refundNo })
  // SDK 会把 NULL 变成 {}
  if (!t || !t.refund_no) return { ok: false, error: '这笔退款已经办完或确认已过期，请刷新后核对' }
  let r
  try {
    r = await refundToChannel({
      channel: t.channel, orderId: t.order_id, transactionId: t.channel_order_id,
      totalCents: t.total_cents, refundCents: t.cents, outRefundNo: t.refund_no, reason: t.note,
    })
  } catch (e) {
    console.error('[pay] refund not confirmed:', refundNo, e.code || e.name || '', e.message)
    return { ok: false, error: explainRefundError(e) }
  }
  try {
    const data = await rpc('admin_refund_finish', { p_refund_no: refundNo, p_refund_id: r.refundId || '' })
    if (data && data.ok === true) return { ok: true, data }
    throw new Error(String(data && data.reason))
  } catch (e) {
    console.error('[pay] CRITICAL: refunded but not recorded:', refundNo, e.message)
    return { ok: false, error: '钱已原路退回，但登记没成功，会员未变动。请再试一次补上登记，不会重复退钱' }
  }
}

module.exports = { refundToChannel, explainRefundError, runRefund }
