/**
 * 自动对账：向渠道核对还没结清的订单，已付款的补发会员。
 *
 * 由 maintenance 每 10 分钟唤起一次。挑哪些订单、多久查一次由库函数 list_reconcile_orders 决定；
 * 发货只走 settle_paid_order（幂等、校验金额），与渠道通知、用户查单同时到达也不会重复发。
 */

/** settle_paid_order 的这些拒绝已有定论（已发过货，或已记为待人工退款），不用再查 */
const SETTLED_REASONS = new Set(['already_settled', 'not_pending', 'user_gone', 'amount_mismatch'])
const CLOSED_STATES = new Set(['CLOSED', 'TRADE_CLOSED', 'REVOKED', 'REFUND'])

/**
 * @param {{ rpc: (name: string, args: object) => Promise<any>, query: (channel: string, orderId: string) => Promise<any>, limit?: number, budgetMs?: number }} deps
 */
async function reconcileOrders({ rpc, query, limit = 20, budgetMs = 12000 }) {
  const started = Date.now()
  const result = { checked: 0, settled: 0, errors: 0 }
  const orders = await rpc('list_reconcile_orders', { p_limit: limit })

  for (const o of Array.isArray(orders) ? orders : []) {
    // 函数上限 30 秒、单次查单最长 10 秒：到点就停，剩下的下一轮再查
    if (Date.now() - started > budgetMs) break
    result.checked++
    try {
      const { state, done } = await checkOne(o)
      if (state === 'settled') result.settled++
      await rpc('record_order_check', { p_order_id: o.order_id, p_state: state, p_done: done })
    } catch (e) {
      result.errors++
      console.error('[pay] reconcile failed:', o.order_id, e && e.message)
      await rpc('record_order_check', { p_order_id: o.order_id, p_state: 'error', p_done: false })
    }
  }
  return result

  async function checkOne(o) {
    let remote
    try {
      remote = await query(o.channel, o.order_id)
    } catch (e) {
      // 微信对没有的单回 404；其余错误说明不了是否已付，抛出去记为失败
      if (!e || e.code !== 'ORDER_NOT_EXIST') throw e
      remote = { tradeState: 'NOT_EXIST' }
    }
    const state = remote.tradeState
    if (!state) throw new Error('channel_state_missing')

    if (state === 'SUCCESS') {
      if (remote.paidCents == null) throw new Error('channel_amount_missing')
      const r = await rpc('settle_paid_order', {
        p_order_id: o.order_id,
        p_channel: o.channel,
        p_channel_order_id: remote.channelOrderId || null,
        p_paid_cents: remote.paidCents,
        p_raw: remote.raw || {},
      })
      if (r && r.ok === true) {
        console.warn('[pay] reconcile settled a paid order:', o.order_id)
        return { state: 'settled', done: true }
      }
      if (!r || !SETTLED_REASONS.has(r.reason)) throw new Error(`settle_rejected: ${r && r.reason}`)
      return { state: r.reason, done: true }
    }

    const closed = CLOSED_STATES.has(state)
    if (o.status === 'pending' && (closed || (o.expired && state !== 'USERPAYING'))) {
      await rpc('fail_payment_order', { p_order_id: o.order_id, p_reason: closed ? state : 'expired' })
    }
    return { state, done: closed || o.closing }
  }
}

module.exports = { reconcileOrders }
