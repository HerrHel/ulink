/**
 * ulink 支付云函数（CloudBase HTTP 服务，CJS）
 *
 * 路由（网关侧配 `/pay` 前缀 + 路径透传，本函数同时兼容带/不带前缀）：
 *   POST /                  { action: 'create' | 'status' }   需 Authorization
 *   POST /notify/wechat     微信支付回调（RSA 验签 + AES-GCM 解密）
 *   POST /notify/alipay     支付宝回调（RSA2 验签，form-urlencoded）
 *   POST /internal/reconcile 自动对账（仅 maintenance，HMAC 签名）
 *   POST /internal/refund   原路退款（仅 admin-console，HMAC 签名绑定退款单号）
 *
 * 三条不可妥协的规矩：
 *   1. **金额只认服务端订单**：下单金额取 `plans.price_cents`，回调金额只用于校验，
 *      不符即拒（`settle_paid_order` 内部再校一次，双层）。
 *   2. **发货幂等**：渠道会重发回调（微信最多 8 次）。幂等由 `status='pending'`
 *      条件更新兜住，重复回调会返回 `already_settled` 而非重复延长权益。
 *   3. **回调必须验签且 fail-closed**：验签失败 / 缺密钥 / 时间戳偏差 → 直接拒绝，
 *      绝不"先发货再补验签"。
 */

const http = require('node:http')
const crypto = require('node:crypto')

const { verifyCbToken } = require('./cb-auth.js')
const { parseAllowedOrigins, createCorsPolicy, sendJson, readRawBody: readRawBodyLimited, consumeRateLimit } = require('./http-kit.js')
// 请求/响应契约：真源 src/contracts/pay.ts（前端 usePayment 同源）
const { isPayAction, parseCreateOrderRequest, parseStatusRequest } = require('./pay-contract.js')
const wxpay = require('./lib/wxpay.js')
const alipay = require('./lib/alipay.js')
const { reconcileOrders } = require('./lib/reconcile.js')
const { runRefund } = require('./lib/channel-refund.js')
const { INTERNAL_HEADER, verifyInternal } = require('./internal-call.js')

const ENV_ID = process.env.CLOUDBASE_ENV_ID || process.env.TCB_ENV || ''
const API_KEY = process.env.CLOUDBASE_APIKEY || ''
const IP_HASH_SALT = process.env.IP_HASH_SALT || 'ulink-pay'
const ALLOWED_ORIGINS = parseAllowedOrigins(process.env.ALLOWED_ORIGINS)

/** 下单限流：每用户 10 次/10 分钟（防止刷单把渠道侧打爆） */
const CREATE_LIMIT = Number(process.env.PAY_CREATE_LIMIT || 10)
const CREATE_WINDOW_SEC = Number(process.env.PAY_CREATE_WINDOW_SEC || 600)
/** 订单有效期（分钟） */
const ORDER_TTL_MIN = Number(process.env.PAY_ORDER_TTL_MIN || 30)
/** 渠道回调是否允许任意来源（回调没有 Origin，这里只做日志，不做拦截） */

let _db = null
function getDb() {
  if (!_db) {
    const app = require('@cloudbase/node-sdk').init({
      env: ENV_ID,
      // 云函数内用环境 API Key 换取服务端权限；缺失时 SDK 会走默认凭证
      ...(API_KEY ? { accessKey: API_KEY } : {}),
    })
    const rdb = app.rdb()
    // SDK 的 rpc() 返回的不是 Promise：只有 then，没有 catch，直接链 .catch 会同步抛错
    // （2026-12-26 起下单因此全部 500）。在这里统一包成真正的 Promise。
    _db = { from: (table) => rdb.from(table), rpc: async (name, args) => rdb.rpc(name, args) }
  }
  return _db
}

// CORS / JSON 响应：真源 cloudbase/_shared/http-kit.ts（build-fn-assets 派生）
const corsPolicy = createCorsPolicy({
  allowedOrigins: ALLOWED_ORIGINS,
  allowHeaders: 'Authorization, Content-Type',
  maxAgeSec: 600,
})
const isOriginAllowed = corsPolicy.isOriginAllowed
const corsHeaders = corsPolicy.headersFor

/** 读不到 plans 表时的套餐名兜底（价格与名称仍以 plans 为准） */
const PLAN_NAMES = { plus_monthly: 'PRO 月付', pro_quarterly: 'PRO 季付', plus_yearly: 'PRO 年付' }
const fallbackPlanName = (planId) => PLAN_NAMES[planId] || planId

function sendText(res, status, text, extra = {}) {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extra,
  })
  res.end(text)
}

/** 收集原始 body（微信回调验签必须用**原文**，不能先 parse 再 stringify） */
const readRawBody = (req, limit = 128 * 1024) => readRawBodyLimited(req, limit)

function sha256Hex(s) {
  return crypto.createHash('sha256').update(s).digest('hex')
}

/** 归一化路径：兼容网关带前缀（/pay/notify/x）与不带前缀（/notify/x） */
function pathname(req) {
  const raw = (req.url || '/').split('?')[0]
  return raw.replace(/^\/pay(?=\/|$)/, '') || '/'
}

/** 需要鉴权的两个 action */
async function handleAuthed(req, res, action, body, cors) {
  const auth = await verifyCbToken(req.headers.authorization, { envId: ENV_ID })
  if (!auth.ok) {
    sendJson(res, 401, { error: 'unauthorized' }, cors)
    return
  }
  const uid = auth.uid
  const db = getDb()

  // 可购套餐列表：价格与周期**只从服务端 plans 表读**，前端不硬编码。
  // 只返回付费且启用的套餐（免费档不走支付）。
  if (action === 'plans') {
    // ⚠️ 不要用 rdb.from(...).where(...)：node-sdk 的 rdb 是 PostgREST 客户端，
    // 数据库角色对 plans/orders 无 SELECT 权限（42501），且没有 where/match 方法。
    // 套餐读取走 SECURITY DEFINER 的 RPC（与 redeem 模式一致）。
    const r = await db.rpc('list_purchase_plans')
    if (r.error) {
      console.error('[pay] list_purchase_plans failed:', r.error)
      sendJson(res, 503, { error: 'temporarily_unavailable' }, cors)
      return
    }
    // 全部 active 档位（含免费）：定价对比表需要免费列；下单时服务端会再校验付费档
    const rows = (Array.isArray(r.data) ? r.data : []).filter(
      (p) => typeof p.priceCents === 'number',
    )
    sendJson(res, 200, { ok: true, plans: rows }, cors)
    return
  }

  if (action === 'create') {
    const parsed = parseCreateOrderRequest(body)
    if (!parsed.ok) {
      sendJson(res, 400, { error: parsed.error }, cors)
      return
    }
    const { planId, channel } = parsed.value

    // 渠道未配置 → 明确告知「未开通」，不要建出永远付不了的订单
    if (channel === 'wechat' && !wxpay.isWxpayConfigured()) {
      sendJson(res, 503, { error: 'channel_not_configured', channel }, cors)
      return
    }
    if (channel === 'alipay' && !alipay.isAlipayConfigured()) {
      sendJson(res, 503, { error: 'channel_not_configured', channel }, cors)
      return
    }

    const isMobile = parsed.value.isMobile || /Mobile|Android|iPhone|iPad/i.test(req.headers['user-agent'] || '')

    // 订单复用：同套餐同渠道的未付订单还能付就直接返回原二维码，不重复调渠道、不耗限流配额。
    // 封禁 / 下架 / 改价 / 换设备类型等能否复用的判断都在 find_reusable_order 里；查询失败按新建处理。
    const found = await db.rpc('find_reusable_order', {
      p_uid: uid,
      p_plan_id: planId,
      p_channel: channel,
      p_mobile: isMobile,
    }).catch((e) => ({ error: e }))
    if (found.error) console.warn('[pay] check existing order failed, fallback to create new:', found.error.message || found.error)
    const reuse = found.data
    if (reuse && reuse.ok === true) {
      sendJson(
        res,
        200,
        {
          ok: true,
          orderId: reuse.order_id,
          planId: reuse.plan_id,
          planName: reuse.plan_name,
          amountCents: reuse.amount_cents,
          currency: reuse.currency,
          channel: reuse.channel,
          qrCode: reuse.qr_code,
          payUrl: reuse.pay_url || null,
          expiresAt: reuse.expires_at,
          reused: true,
        },
        cors,
      )
      return
    }

    // 限流 fail-closed（真正新建订单时才消费限流计数）
    // 2026-11-14 审计 #31：限流键只按 uid，不混入客户端可控 IP。
    // 旧实现把 clientIp(req)（优先信任 x-real-ip）哈希进 key，换一次请求头就换一个
    // 限流桶，10 次/10 分钟防刷单形同虚设。
    const rl = await consumeRateLimit(db, `pay-create:${uid}`, CREATE_LIMIT, CREATE_WINDOW_SEC, (err) =>
      console.error('[pay] rate limit failed (fail-closed):', err),
    )
    if (rl === 'error') {
      sendJson(res, 503, { error: 'temporarily_unavailable' }, cors)
      return
    }
    // consumeRateLimit 只认显式 true（拒绝时 data 可能是 {} 而非 false）
    if (rl === 'limited') {
      sendJson(res, 429, { error: 'rate_limited' }, { ...cors, 'Retry-After': String(CREATE_WINDOW_SEC) })
      return
    }

    // 建单：金额唯一来源是服务端 plans 表
    const cr = await db.rpc('create_payment_order', {
      p_uid: uid,
      p_plan_id: planId,
      p_channel: channel,
      p_ttl_minutes: ORDER_TTL_MIN,
    })
    if (cr.error) {
      if (String(cr.error.message || cr.error).includes('account_banned')) {
        sendJson(res, 403, { error: 'account_banned' }, cors)
        return
      }
      console.error('[pay] create_payment_order failed:', cr.error)
      sendJson(res, 503, { error: 'temporarily_unavailable' }, cors)
      return
    }
    const order = cr.data || {}
    if (order.ok !== true) {
      sendJson(res, 400, { error: order.reason || 'create_failed' }, cors)
      return
    }

    // 调渠道下单
    let payResult
    try {
      if (channel === 'wechat') {
        payResult = await wxpay.createNativeOrder({
          outTradeNo: order.order_id,
          description: order.plan_name || 'ulink 订阅',
          totalCents: order.amount_cents,
          expireMinutes: ORDER_TTL_MIN,
        })
      } else {
        payResult = await alipay.createOrder({
          outTradeNo: order.order_id,
          subject: order.plan_name || 'ulink 订阅',
          totalCents: order.amount_cents,
          timeoutMinutes: ORDER_TTL_MIN,
          isMobile,
        })
      }
    } catch (e) {
      console.error('[pay] channel create failed:', channel, e.message)
      // 渠道侧失败：把订单置失败，避免留下永远 pending 的脏单
      await db.rpc('fail_payment_order', { p_order_id: order.order_id, p_reason: 'channel_create_failed' })
      sendJson(res, 502, { error: 'channel_error' }, cors)
      return
    }

    const qrCode = payResult.codeUrl || payResult.qrCode || payResult.payUrl
    const payUrl = payResult.payUrl || null
    // 2026-11-14 审计 #33：原实现不检查返回值，RPC 失败仍把内存里的二维码交给
    // 前端（DB 里 pay_payload 为空 → 查单拿不到码、订单复用查询恒不命中而重复建单）。
    const attached = await db.rpc('attach_pay_payload', {
      p_order_id: order.order_id,
      p_payload: { qrCode, payUrl, channel, mobile: isMobile },
      p_channel_order_id: null,
    })
    if (attached.error || attached.data?.ok === false) {
      console.error('[pay] attach_pay_payload failed:', attached.error || attached.data)
      await db.rpc('fail_payment_order', { p_order_id: order.order_id, p_reason: 'attach_failed' }).catch(() => {})
      sendJson(res, 503, { error: 'order_attach_failed' }, cors)
      return
    }

    sendJson(
      res,
      200,
      {
        ok: true,
        orderId: order.order_id,
        planId: order.plan_id,
        planName: order.plan_name,
        amountCents: order.amount_cents,
        currency: order.currency,
        channel,
        qrCode,
        payUrl,
        expiresAt: order.expires_at,
      },
      cors,
    )
    return
  }

  if (action === 'status') {
    const parsedStatus = parseStatusRequest(body)
    if (!parsedStatus.ok) {
      sendJson(res, 400, { error: parsedStatus.error }, cors)
      return
    }
    const { orderId } = parsedStatus.value
    const fetchOrder = async () => {
      const r = await db.rpc('get_payment_order', { p_order_id: orderId, p_uid: uid })
      if (r.error) {
        console.error('[pay] get_payment_order failed:', r.error)
        return { error: r.error }
      }
      return r.data || {}
    }

    const first = await fetchOrder()
    if (first.error) {
      sendJson(res, 503, { error: 'temporarily_unavailable' }, cors)
      return
    }
    // RPC 内部归一化：不存在与「不属于你」都返回 order_not_found，避免订单号探测
    if (first.ok !== true) {
      sendJson(res, 404, { error: 'order_not_found' }, cors)
      return
    }
    const row = first.order

    const expired = row.expiresAt ? new Date(row.expiresAt).getTime() < Date.now() : false
    const isChannelOrder = row.channel === 'wechat' || row.channel === 'alipay'

    /** 查渠道；已付足额则结算并返回最新订单（settledOrder），否则只返回渠道状态；查单异常直接抛出 */
    const syncFromChannel = async () => {
      const remote =
        row.channel === 'wechat'
          ? await wxpay.queryOrder(orderId)
          : await alipay.queryOrder(orderId)
      // 容忍两个渠道的字段命名差异；金额缺失时绝不发货（NULL 会跳过金额校验）
      const paidCents = remote.paidCents ?? remote.totalCents ?? null
      const channelOrderId = remote.channelOrderId || remote.transactionId || null
      if (remote.tradeState === 'SUCCESS' && paidCents != null) {
        const settled = await db.rpc('settle_paid_order', {
          p_order_id: orderId,
          p_channel: row.channel,
          p_channel_order_id: channelOrderId,
          p_paid_cents: paidCents,
          p_raw: remote.raw || {},
        })
        if (settled.error || (settled.data && settled.data.ok !== true &&
          settled.data.reason !== 'already_settled' && settled.data.reason !== 'not_pending')) {
          console.error('[pay] settle via query rejected:', settled.error || JSON.stringify(settled.data))
        }
        const again = await fetchOrder()
        if (again.ok === true) return { settledOrder: again.order, tradeState: remote.tradeState }
      }
      return { settledOrder: null, tradeState: remote.tradeState }
    }

    if (expired && row.status === 'pending') {
      // 2026-11-29 红队：本地过期 ≠ 渠道没收款。支付宝 timeout_express 比本地 TTL 长 5 分钟，
      // 微信 time_expire 在渠道下单时才起算；用户卡在最后几十秒付款、回调又迟到时，
      // 旧实现在这里直接把订单置 failed → 钱扣了权益没到。先查渠道：已付即结算发货；
      // 查单失败（网络抖动）则本次不关单，返回 pending 让前端下次再查，绝不在不确定时关单。
      if (isChannelOrder) {
        let synced = null
        try {
          synced = await syncFromChannel()
        } catch (e) {
          // 微信 404 ORDER_NOT_EXIST：渠道根本没这笔单，必然未付款，照常关单；
          // 其余错误（网络 / 5xx）不确定是否已付，本次保持 pending
          if (!(e && (e.status === 404 || e.code === 'ORDER_NOT_EXIST'))) {
            console.warn('[pay] queryOrder before expire failed, keep pending:', e.message)
            sendJson(res, 200, { ok: true, order: row }, cors)
            return
          }
          synced = { settledOrder: null, tradeState: 'NOT_EXIST' }
        }
        if (synced.settledOrder) {
          sendJson(res, 200, { ok: true, order: synced.settledOrder }, cors)
          return
        }
        // 用户正在输密码（USERPAYING）：渠道可能马上成功，本次不关单；
        // 渠道已收款（SUCCESS）但这次没能结算：更不能关单，留给下次查单或回调
        if (synced.tradeState === 'USERPAYING' || synced.tradeState === 'SUCCESS') {
          sendJson(res, 200, { ok: true, order: row }, cors)
          return
        }
        // 微信侧顺手关单，避免过期后仍可扫码付款（支付宝靠 timeout_express 自然关闭；
        // 即便之后仍有付款，settle_paid_order 也会对 failed 订单照常履约）
        if (row.channel === 'wechat') {
          wxpay.closeOrder(orderId).catch((e) => console.warn('[pay] wxpay closeOrder failed:', e.message))
        }
      }
      // 2026-11-14 审计 #32：原实现 `.catch(()=>{})` 后无条件把 row.status 改成
      // failed，RPC 失败也照报；若后续人工补发权益，前端见 failed 即停轮询。
      const failed = await db.rpc('fail_payment_order', { p_order_id: orderId, p_reason: 'expired' }).catch((e) => ({ error: e }))
      if (failed.error) {
        sendJson(res, 503, { error: 'temporarily_unavailable' }, cors)
        return
      }
      if (failed.data?.ok === false) {
        // 订单已不是 pending：多半是付款回调在查单与关单之间完成了结算 → 回读真实状态
        const latest = await fetchOrder()
        if (latest.ok === true) {
          sendJson(res, 200, { ok: true, order: latest.order }, cors)
          return
        }
        sendJson(res, 503, { error: 'temporarily_unavailable' }, cors)
        return
      }
      row.status = 'failed'
    }

    // 主动查渠道（前端可选 sync=1，用于回调延迟时的兜底）
    // 仅微信/支付宝订单可查渠道；redeem/manual 等订单没有渠道单可查，避免无意义报错刷日志
    const wantSync = parsedStatus.value.sync
    if (wantSync && row.status === 'pending' && !expired && isChannelOrder) {
      try {
        const synced = await syncFromChannel()
        if (synced.settledOrder) {
          sendJson(res, 200, { ok: true, order: synced.settledOrder }, cors)
          return
        }
        if (synced.tradeState === 'CLOSED' || synced.tradeState === 'REVOKED') {
          await db.rpc('fail_payment_order', { p_order_id: orderId, p_reason: synced.tradeState })
        }
      } catch (e) {
        // 查单失败不影响本地状态返回（前端继续轮询）
        console.warn('[pay] queryOrder failed:', e.message)
      }
    }

    sendJson(res, 200, { ok: true, order: row }, cors)
    return
  }

  if (action === 'transactions' || action === 'orders') {
    const limit = Math.min(Math.max(Number(body.limit) || 10, 1), 100)
    const offset = Math.max(Number(body.offset) || 0, 0)

    let query = db
      .from('orders')
      .select('id, user_id, plan_id, amount_cents, currency, channel, channel_order_id, status, paid_at, created_at, expires_at, idempotency_key', { count: 'exact' })
      .eq('user_id', uid)

    if (body.status === 'all') {
      // 允许显式指定 'all' 查询包含待支付的所有订单
    } else if (body.status && typeof body.status === 'string') {
      query = query.eq('status', body.status)
    } else {
      // 交易账单默认只展示已完成/已生效交易（已支付、已退款），避免未支付待付款单混入账单
      query = query.in('status', ['paid', 'refunded'])
    }

    const ordersRes = await query
      .order('created_at', { ascending: false })
      .range(offset, offset + limit - 1)

    if (ordersRes.error) {
      console.error('[pay] list orders failed:', ordersRes.error)
      sendJson(res, 503, { error: 'temporarily_unavailable' }, cors)
      return
    }

    let plansMap = {}
    try {
      const pr = await db.rpc('list_purchase_plans')
      if (Array.isArray(pr.data)) {
        for (const p of pr.data) {
          if (p.planId) plansMap[p.planId] = p.name
        }
      }
    } catch { /* ignore */ }

    const rawList = ordersRes.data || []
    const total = typeof ordersRes.count === 'number' ? ordersRes.count : rawList.length

    const list = rawList.map((o) => {
      let type = 'purchase'
      let typeLabel = '充值'
      let channelLabel = '微信支付'
      if (o.channel === 'wechat') channelLabel = '微信支付'
      else if (o.channel === 'alipay') channelLabel = '支付宝'
      else if (o.channel === 'redeem') {
        type = 'redeem'
        typeLabel = '兑换码'
        channelLabel = '兑换码'
      } else if (o.channel === 'manual') {
        type = 'gift'
        typeLabel = '赠送金额'
        channelLabel = '-'
      }

      if (o.amount_cents === 0 && o.channel !== 'redeem') {
        type = 'gift'
        typeLabel = '赠送金额'
        channelLabel = '-'
      }

      let statusLabel = '充值成功'
      if (o.status === 'paid') {
        statusLabel = type === 'gift' ? '额度到账' : (o.channel === 'redeem' ? '额度到账' : '充值成功')
      } else if (o.status === 'pending') {
        statusLabel = '待支付'
      } else if (o.status === 'failed') {
        statusLabel = '已取消'
      } else if (o.status === 'refunded') {
        statusLabel = '已退款'
      }

      const planName = plansMap[o.plan_id] || fallbackPlanName(o.plan_id)
      let notes = '-'
      if (o.channel === 'redeem') {
        notes = o.idempotency_key ? `兑换码: ${o.idempotency_key}` : (planName || '兑换码核销')
      } else if (planName) {
        notes = planName
      }

      return {
        orderId: o.id,
        channelOrderId: o.channel_order_id,
        createdAt: o.created_at,
        paidAt: o.paid_at,
        amountYen: (o.amount_cents / 100).toFixed(2),
        amountCents: o.amount_cents,
        currency: o.currency || 'CNY',
        type,
        typeLabel,
        channel: o.channel,
        channelLabel,
        status: o.status,
        statusLabel,
        planId: o.plan_id,
        planName,
        // orders.expires_at 是付款截止时间，不是会员有效期，不能写进备注
        notes,
        redeemCode: o.channel === 'redeem' ? o.idempotency_key || null : null,
      }
    })

    sendJson(res, 200, { ok: true, list, total }, cors)
    return
  }

  sendJson(res, 400, { error: 'unknown_action' }, cors)
}

/** 微信回调：务必返回 200 + {"code":"SUCCESS"}，否则微信会按 8 次梯度重推 */
async function handleWxpayNotify(req, res) {
  if (!wxpay.isWxpayConfigured()) {
    sendJson(res, 503, { code: 'FAIL', message: 'not_configured' })
    return
  }
  const rawBody = await readRawBody(req)
  const parsed = wxpay.parsePaidNotify(req.headers, rawBody)
  if (parsed.reason === 'ignored_event') {
    const failed = wxpay.parseRefundFailedNotify(req.headers, rawBody)
    if (failed.ok) {
      const r = await getDb().rpc('record_refund_failure', {
        p_order_id: failed.outTradeNo, p_refund_no: failed.outRefundNo, p_status: failed.status, p_cents: failed.refundCents,
      })
      // 没记上就让微信重推，否则没人知道这笔钱没退到
      if (r.error) console.error('[pay] CRITICAL: refund failure not recorded:', failed.outRefundNo, r.error.message || r.error)
      sendJson(res, r.error ? 500 : 200, r.error ? { code: 'FAIL', message: 'record_error' } : { code: 'SUCCESS', message: 'ok' })
      return
    }
    if (failed.reason !== 'ignored_event') {
      console.warn('[pay] wxpay refund notify rejected:', failed.reason)
      sendJson(res, 400, { code: 'FAIL', message: failed.reason })
      return
    }
  }
  if (!parsed.ok) {
    // 验签失败/事件不符：返回非 2xx，渠道会重推（便于排查），但绝不发货
    console.warn('[pay] wxpay notify rejected:', parsed.reason)
    const status = parsed.reason === 'ignored_event' ? 200 : 400
    sendJson(res, status, { code: parsed.reason === 'ignored_event' ? 'SUCCESS' : 'FAIL', message: parsed.reason })
    return
  }

  // 金额解析失败必须拒绝回调让渠道重推：settle_paid_order 对 NULL 会跳过金额校验
  if (parsed.paidCents == null) {
    console.warn('[pay] wxpay notify missing amount, reject for retry')
    sendJson(res, 400, { code: 'FAIL', message: 'amount_missing' })
    return
  }

  const db = getDb()
  const r = await db.rpc('settle_paid_order', {
    p_order_id: parsed.outTradeNo,
    p_channel: 'wechat',
    p_channel_order_id: parsed.channelOrderId,
    p_paid_cents: parsed.paidCents,
    p_raw: parsed.raw,
  })
  if (r.error) {
    console.error('[pay] settle failed (wechat):', r.error)
    sendJson(res, 500, { code: 'FAIL', message: 'settle_error' })
    return
  }
  const data = r.data || {}
  // 幂等命中才回 SUCCESS：already_settled，或订单本来就已经是 paid 的 not_pending。
  // 若 not_pending 的订单实际是 failed/refunded（超时清理后用户仍完成支付），
  // 说明发生「已扣款但无法发货」——必须高标准日志 + 回 FAIL 让渠道持续重试提示人工介入，
  // 绝不能静默回 SUCCESS 吞掉这笔钱。
  const alreadyPaid = data.reason === 'already_settled' || (data.reason === 'not_pending' && data.status === 'paid')
  // 2026-11-14 审计 #32：order_expired 也是「渠道已扣款但无法发货」，
  // 必须与 not_pending 一样触发 CRITICAL 人工退款告警，否则回调重推 8 次
  // 全部静默失败，钱扣了、货没发、没人知道。
  // 2026-11-29：settle_paid_order 已改为迟到付款照常履约（不再返回 order_expired、
  // failed 订单可结算），这里仅剩「已退款」与「账号已注销（user_gone）」两类不可履约。
  const unfulfillable = data.reason === 'order_expired' || data.reason === 'user_gone' ||
    (data.reason === 'not_pending' && data.status !== 'paid')
  const ok = data.ok === true || alreadyPaid
  if (unfulfillable) {
    console.error('[pay] CRITICAL: paid callback for closed order, manual refund required (wechat):', JSON.stringify(data))
  } else if (!ok) {
    console.error('[pay] settle rejected (wechat):', JSON.stringify(data))
  }
  sendJson(res, ok ? 200 : 400, { code: ok ? 'SUCCESS' : 'FAIL', message: ok ? '成功' : data.reason })
}

/** 支付宝回调：返回纯文本 `success`（小写），否则支付宝会重推 */
async function handleAlipayNotify(req, res) {
  if (!alipay.isAlipayConfigured()) {
    sendText(res, 503, 'failure')
    return
  }
  const rawBody = await readRawBody(req)
  const params = Object.fromEntries(new URLSearchParams(rawBody))
  const parsed = alipay.parsePaidNotify(params)
  if (!parsed.ok) {
    console.warn('[pay] alipay notify rejected:', parsed.reason)
    sendText(res, parsed.reason === 'not_success' ? 200 : 400, parsed.reason === 'not_success' ? 'success' : 'failure')
    return
  }

  // 金额解析失败必须拒绝回调让渠道重推：settle_paid_order 对 NULL 会跳过金额校验
  if (parsed.paidCents == null) {
    console.warn('[pay] alipay notify missing amount, reject for retry')
    sendText(res, 400, 'failure')
    return
  }

  const db = getDb()
  const r = await db.rpc('settle_paid_order', {
    p_order_id: parsed.outTradeNo,
    p_channel: 'alipay',
    p_channel_order_id: parsed.channelOrderId,
    p_paid_cents: parsed.paidCents,
    p_raw: parsed.raw,
  })
  if (r.error) {
    console.error('[pay] settle failed (alipay):', r.error)
    sendText(res, 500, 'failure')
    return
  }
  const data = r.data || {}
  // 同微信侧：只有「本已 paid」才算幂等成功；failed/refunded 订单收到真实付款
  // 属不可履约，必须留 CRITICAL 日志并回 failure 触发渠道重试，禁止静默吞单。
  const alreadyPaid = data.reason === 'already_settled' || (data.reason === 'not_pending' && data.status === 'paid')
  // 2026-11-14 审计 #32：order_expired 也是「渠道已扣款但无法发货」，
  // 必须与 not_pending 一样触发 CRITICAL 人工退款告警，否则回调重推 8 次
  // 全部静默失败，钱扣了、货没发、没人知道。
  // 2026-11-29：settle_paid_order 已改为迟到付款照常履约（不再返回 order_expired、
  // failed 订单可结算），这里仅剩「已退款」与「账号已注销（user_gone）」两类不可履约。
  const unfulfillable = data.reason === 'order_expired' || data.reason === 'user_gone' ||
    (data.reason === 'not_pending' && data.status !== 'paid')
  const ok = data.ok === true || alreadyPaid
  if (unfulfillable) {
    console.error('[pay] CRITICAL: paid callback for closed order, manual refund required (alipay):', JSON.stringify(data))
  } else if (!ok) {
    console.error('[pay] settle rejected (alipay):', JSON.stringify(data))
  }
  sendText(res, ok ? 200 : 400, ok ? 'success' : 'failure')
}

async function rpcOrThrow(name, args) {
  const r = await getDb().rpc(name, args)
  if (r.error) throw new Error(`${name}: ${r.error.message || r.error}`)
  return r.data
}

/** 自动对账入口：只认同环境云函数的签名，不接受用户令牌 */
async function handleReconcile(req, res) {
  if (!verifyInternal(API_KEY, 'reconcile', req.headers[INTERNAL_HEADER])) {
    sendJson(res, 403, { error: 'forbidden' })
    return
  }
  const result = await reconcileOrders({
    rpc: rpcOrThrow,
    query: (channel, orderId) => (channel === 'wechat' ? wxpay : alipay).queryOrder(orderId),
  })
  sendJson(res, 200, { ok: true, ...result })
}

/**
 * 原路退款入口：签名绑定退款单号；退多少、退给哪笔订单只看数据库里管理员刚确认过的记录，
 * 请求里没有金额，签名泄露也只能重试那一笔（渠道按单号去重）。
 */
async function handleRefund(req, res) {
  let refundNo = null
  try { refundNo = JSON.parse(await readRawBody(req, 1024)).refundNo } catch { /* 按无权限处理 */ }
  if (typeof refundNo !== 'string' || !verifyInternal(API_KEY, `refund:${refundNo}`, req.headers[INTERNAL_HEADER])) {
    sendJson(res, 403, { error: 'forbidden' })
    return
  }
  sendJson(res, 200, await runRefund(rpcOrThrow, refundNo))
}

const INTERNAL_ROUTES = { '/internal/reconcile': handleReconcile, '/internal/refund': handleRefund }

const server = http.createServer(async (req, res) => {
  const origin = req.headers.origin || ''
  const cors = corsHeaders(origin)
  const p = pathname(req)

  if (Object.hasOwn(INTERNAL_ROUTES, p) && req.method === 'POST') {
    try {
      await INTERNAL_ROUTES[p](req, res)
    } catch (e) {
      console.error(`[pay] ${p} unhandled:`, e && e.message)
      if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' })
    }
    return
  }

  // 回调端点：不走 CORS / Origin 校验（渠道服务端直连，没有 Origin）
  if (p === '/notify/wechat' || p === '/notify/alipay') {
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method_not_allowed' }, { Allow: 'POST' })
      return
    }
    try {
      if (p === '/notify/wechat') await handleWxpayNotify(req, res)
      else await handleAlipayNotify(req, res)
    } catch (e) {
      console.error('[pay] notify unhandled:', e)
      if (!res.headersSent) sendJson(res, 500, { code: 'FAIL', message: 'internal_error' })
    }
    return
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(isOriginAllowed(origin) ? 200 : 403, cors)
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method_not_allowed' }, { ...cors, Allow: 'POST' })
    return
  }
  if (!ENV_ID) {
    sendJson(res, 503, { error: 'not_configured' }, cors)
    return
  }
  if (!isOriginAllowed(origin)) {
    sendJson(res, 403, { error: 'origin_not_allowed' }, cors)
    return
  }

  try {
    const rawBody = await readRawBody(req)
    let body = {}
    if (rawBody) {
      try {
        body = JSON.parse(rawBody)
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('not_object')
      } catch {
        sendJson(res, 400, { error: 'invalid_json' }, cors)
        return
      }
    }
    const action = body.action
    // 路由白名单 = 契约 PAY_ACTIONS（曾漏 transactions/orders，导致「交易明细」永远 400 unknown_action）
    if (!isPayAction(action)) {
      sendJson(res, 400, { error: 'unknown_action' }, cors)
      return
    }
    await handleAuthed(req, res, action, body, cors)
  } catch (e) {
    if (e.message === 'too_large') {
      sendJson(res, 413, { error: 'body_too_large' }, cors)
      return
    }
    console.error('[pay] unhandled:', e)
    if (!res.headersSent) sendJson(res, 500, { error: 'internal_error' }, cors)
  }
})

const PORT = Number(process.env.PORT) || 9000
server.listen(PORT, () => {
  console.log('[pay] listening on :' + PORT)
  console.log('[pay] channels — wechat:', wxpay.isWxpayConfigured(), '| alipay:', alipay.isAlipayConfigured())
})
