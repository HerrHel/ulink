/**
 * 本地管理页的「一键原路退款」：直接在本机调用渠道退款接口。
 *
 * - 只在本机 `npm run admin` 使用（密钥从 .env.local 读，和 pay 云函数同一套 WXPAY_* / ALIPAY_*）；
 *   手机在线后台（admin.ulink.ren）不包含此能力。
 * - 只负责向渠道发起退款并返回结果；数据库登记仍走 queries.mjs 的 refund 写操作（同一个 opId 去重）。
 * - 幂等：out_refund_no / out_request_no 由「订单号 + 已退金额」拼出，同一状态重试不会重复退钱。
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')
const require = createRequire(import.meta.url)
const wxpay = require(resolve(ROOT, 'cloudbase/functions/pay/lib/wxpay.js'))
const alipay = require(resolve(ROOT, 'cloudbase/functions/pay/lib/alipay.js'))

/** 把 .env.local 里的渠道密钥补进 process.env（已有环境变量优先） */
export function loadChannelEnv(file = resolve(ROOT, '.env.local')) {
  if (!existsSync(file)) return
  const raw = readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
  // 带引号的值可以跨多行（直接粘贴的 PEM 密钥）
  for (const m of raw.matchAll(/^[ \t]*(WXPAY_[A-Z0-9_]+|ALIPAY_[A-Z0-9_]+)[ \t]*=[ \t]*("[^"]*"[ \t]*$|'[^']*'[ \t]*$|.*$)/gm)) {
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    if (!process.env[m[1]]) process.env[m[1]] = v
  }
}

/** 退款单号：渠道侧按它幂等，同一订单同一已退金额重试都得到同一笔退款 */
export function refundNo(orderId, refundedBefore = 0) {
  return `RF_${orderId}${refundedBefore ? `_${refundedBefore}` : ''}`
}

/** 某渠道的密钥是否齐全（用于前端是否显示按钮） */
export function channelReady(channel) {
  loadChannelEnv()
  if (channel === 'wechat') return wxpay.isWxpayConfigured()
  if (channel === 'alipay') return alipay.isAlipayConfigured()
  return false
}

const NOT_DONE = {
  CLOSED: '微信返回「退款关闭」，钱没有退，会员未变动。请到微信商户平台处理，退成后再点「登记退款」',
  ABNORMAL: '微信返回「退款异常」（常见于付款银行卡已注销），钱没有退到用户手里，会员未变动。请到微信商户平台处理，退成后再点「登记退款」',
  UNCONFIRMED: '支付宝还没有确认退款成功，会员未变动。请过十几秒点「重试」，不会重复退钱',
}
const notDone = (status) => Object.assign(new Error(NOT_DONE[status] || `渠道返回了不认识的退款状态（${status || '空'}），会员未变动。请到商户平台核对`), { code: `REFUND_${status || 'UNKNOWN'}` })

/** 渠道报错 → 给管理员看的说明 */
export function explainRefundError(e) {
  const m = String(e?.message || '')
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError' || m === 'fetch failed') return '没有收到渠道的回复，不确定是否已退。请点「重试」，不会重复退钱'
  if (m.startsWith('channel_not_configured')) return '本机没有配置该渠道的商户密钥（.env.local）'
  if (m.startsWith('wxpay_api_error')) return `微信退款接口拒绝：${m.replace('wxpay_api_error: ', '')}。如果已在商户平台退过，请用「登记退款」`
  if (m.startsWith('alipay_refund_failed')) return `支付宝退款接口拒绝：${m.replace('alipay_refund_failed: ', '')}。如果已在商户平台退过，请用「登记退款」`
  if (m.startsWith('alipay_refund_query_failed')) return '没查到支付宝的退款结果，会员未变动。请点「重试」，不会重复退钱'
  return m
}

/**
 * 向渠道发起退款（全额剩余金额）。只有渠道确认退成或受理才返回，其余一律抛错，调用方不得登记。
 * @returns {Promise<{ refundId: string|null, outRefundNo: string, status: string|null }>}
 */
export async function refundToChannel({ channel, orderId, transactionId, totalCents, refundCents, refundedBefore = 0, reason }) {
  loadChannelEnv()
  const outRefundNo = refundNo(orderId, refundedBefore)
  if (channel === 'wechat') {
    if (!wxpay.isWxpayConfigured()) throw new Error('channel_not_configured: 本机 .env.local 缺少 WXPAY_* 配置')
    const r = await wxpay.createRefund({ outTradeNo: orderId, transactionId, refundCents, totalCents, outRefundNo, reason })
    // CLOSED＝没退；ABNORMAL＝退到用户银行卡失败，钱没到用户手里：都不能登记（登记会扣会员）
    if (r.status !== 'SUCCESS' && r.status !== 'PROCESSING') throw notDone(r.status)
    return r
  }
  if (channel === 'alipay') {
    if (!alipay.isAlipayConfigured()) throw new Error('channel_not_configured: 本机 .env.local 缺少 ALIPAY_* 配置')
    const r = await alipay.refundOrder({ outTradeNo: orderId, refundCents, outRequestNo: outRefundNo, reason })
    if (r.status !== 'SUCCESS') {
      const checked = await alipay.queryRefund({ outTradeNo: orderId, outRequestNo: outRefundNo })
      if (checked.status !== 'SUCCESS') throw notDone('UNCONFIRMED')
    }
    return { refundId: r.refundId, outRefundNo, status: 'SUCCESS' }
  }
  throw new Error('channel_not_refundable: 只有微信 / 支付宝订单可以原路退款')
}
