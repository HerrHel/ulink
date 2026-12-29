/**
 * 本地管理页的「一键原路退款」：直接在本机调用渠道退款接口。
 *
 * - 只在本机 `npm run admin` 使用（密钥从 .env.local 读，和 pay 云函数同一套 WXPAY_* / ALIPAY_*）；
 *   手机在线后台走 pay 云函数，渠道调用与报错说明共用 cloudbase/functions/pay/lib/channel-refund.js。
 * - 只负责向渠道发起退款并返回结果；数据库登记仍走 queries.mjs 的 refund 写操作（同一个 opId 去重）。
 * - 幂等：out_refund_no / out_request_no 由「订单号 + 已退金额」拼出，同一状态重试不会重复退钱；
 *   线上后台在数据库 admin_refund_begin 里按同一规则生成，两边各点一次也只退一次。
 */
import { createRequire } from 'node:module'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

const ROOT = resolve(import.meta.dirname, '../..')
const require = createRequire(import.meta.url)
const wxpay = require(resolve(ROOT, 'cloudbase/functions/pay/lib/wxpay.js'))
const alipay = require(resolve(ROOT, 'cloudbase/functions/pay/lib/alipay.js'))
const shared = require(resolve(ROOT, 'cloudbase/functions/pay/lib/channel-refund.js'))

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

/** 渠道报错 → 给管理员看的说明 */
export function explainRefundError(e) {
  if (String(e?.message || '').startsWith('channel_not_configured')) return '本机没有配置该渠道的商户密钥（.env.local）'
  return shared.explainRefundError(e)
}

/**
 * 向渠道发起退款（全额剩余金额）。只有渠道确认退成或受理才返回，其余一律抛错，调用方不得登记。
 * @returns {Promise<{ refundId: string|null, outRefundNo: string, status: string|null }>}
 */
export async function refundToChannel({ refundedBefore = 0, ...input }) {
  loadChannelEnv()
  return shared.refundToChannel({ ...input, outRefundNo: refundNo(input.orderId, refundedBefore) })
}
