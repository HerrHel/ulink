/**
 * ai-api 的 AI 访问权判断（2026-11-21）。独立模块：index.js 一加载就会监听端口，无法直接单测。
 * 只依赖传入的 db（@cloudbase/node-sdk rdb 客户端，仅用到 db.rpc）。
 */
'use strict'

/**
 * AI 访问权（2026-11-21）：大模型能力为 PRO 专属，免费用户按终身试用次数（ai.trial.total）。
 *   PRO  → consume_ai_access 放行后，再计入 PRO 每日请求数 ai.requests.daily
 *   免费 → consume_ai_access 原子扣 1 次试用
 * 返回 { allowed, consumed: 'trial'|'daily'|null, reason }。任何 RPC 故障 fail-closed（allowed=false）：
 * extract 退化为只读 HTML（免费能力照常可用），candidates 直接拒绝。
 */
async function checkAiAccess(db, uid) {
  if (!uid) return { allowed: false, consumed: null, reason: 'login_required' }
  try {
    const a = await db.rpc('consume_ai_access', { p_uid: uid })
    if (a.error) {
      console.error('[ai-api] consume_ai_access failed (fail-closed):', String(a.error))
      return { allowed: false, consumed: null, reason: 'quota_unavailable' }
    }
    const d = a.data || {}
    if (d.reason === 'banned') return { allowed: false, consumed: null, reason: 'account_banned' }
    if (d.ok !== true) return { allowed: false, consumed: null, reason: 'ai_trial_exhausted' }
    if (d.tier === 'trial') return { allowed: true, consumed: 'trial', reason: null }
    const daily = await db.rpc('consume_daily_feature_quota', {
      p_uid: uid, p_feature: 'ai.requests.daily', p_key_prefix: 'ai:req:',
    })
    if (daily.error) {
      console.error('[ai-api] daily quota failed (fail-closed):', String(daily.error))
      return { allowed: false, consumed: null, reason: 'quota_unavailable' }
    }
    if (!daily.data || daily.data.ok !== true) {
      // scope=monthly：PRO 每月次数（主限额）用完；否则为每日防滥用上限
      const reason = daily.data && daily.data.scope === 'monthly' ? 'monthly_exhausted' : 'daily_exhausted'
      return { allowed: false, consumed: null, reason }
    }
    // 记下扣在账号时区的哪一天 / 哪个月：退还时原样带回，跨零点不会退到新一天（20261208000003）
    return {
      allowed: true,
      consumed: 'daily',
      reason: null,
      quotaDay: typeof daily.data.day === 'string' ? daily.data.day : undefined,
      quotaMonth: typeof daily.data.month === 'string' ? daily.data.month : undefined,
    }
  } catch (err) {
    console.error('[ai-api] ai access check threw (fail-closed):', String(err))
    return { allowed: false, consumed: null, reason: 'quota_unavailable' }
  }
}

/**
 * 本次未真正产出 AI 结果（上游失败 / 被跳过）时退还已扣次数。
 * keys：checkAiAccess 返回的 { quotaDay, quotaMonth }，有则精确退到扣减当天（旧调用方不传时按当前时刻）。
 */
async function refundAiAccess(db, uid, consumed, keys) {
  try {
    if (consumed === 'trial') await db.rpc('refund_ai_trial', { p_uid: uid })
    else if (consumed === 'daily') {
      const args = { p_uid: uid, p_feature: 'ai.requests.daily' }
      if (keys && typeof keys.quotaDay === 'string') args.p_day = keys.quotaDay
      if (keys && typeof keys.quotaMonth === 'string') args.p_month = keys.quotaMonth
      await db.rpc('refund_daily_feature_quota', args)
    }
  } catch (err) {
    console.warn('[ai-api] refund failed:', String(err))
  }
}

/**
 * extract 请求体带 noAi: true：只读网页原标题 / 描述（免费能力），不调大模型、不扣任何次数。
 * 免费用户新建书签时的自动预填走这条路，AI 提炼要用户点「AI 补全」才发生（2026-11-29）。
 */
function extractSkipsAi(action, bodyBuffer) {
  if (action !== 'extract' || !bodyBuffer || !bodyBuffer.length) return false
  try {
    const body = JSON.parse(bodyBuffer.toString('utf8'))
    return !!(body && body.noAi === true)
  } catch {
    return false
  }
}

/**
 * 扣当天次数之前先看请求本身是否成立：返回 { status, error }，没问题返回 null。
 * 错误码与 handler 自己的校验一致；安全校验（内网地址、DNS）仍由 handler 做。
 */
function requestProblem(action, method, bodyBuffer, queryUrl) {
  const isPost = (method || 'GET').toUpperCase() === 'POST'
  if (!isPost && (action !== 'extract' || (method || 'GET').toUpperCase() !== 'GET')) {
    return { status: 405, error: 'method_not_allowed' }
  }
  let body = null
  if (isPost) {
    try {
      body = JSON.parse((bodyBuffer || Buffer.alloc(0)).toString('utf8'))
    } catch { /* 下面统一按非法处理 */ }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return { status: 400, error: 'invalid_json' }
  }
  if (action === 'candidates') {
    if (body.type !== 'similar' && body.type !== 'intent') return { status: 400, error: 'invalid_type' }
    // 与 handler 的 sanitizeForPrompt 同口径：只有控制字符 / 反引号 / 空白也算空
    if (body.type === 'intent' && !String(body.query ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff`]/g, ' ').trim()) {
      return { status: 400, error: 'empty_query' }
    }
  }
  if (action !== 'extract') return null
  const raw = isPost ? body.url : queryUrl
  if (typeof raw !== 'string' || !/^https?:\/\//i.test(raw.trim())) return { status: 400, error: 'invalid_url' }
  try {
    new URL(raw.trim())
    return null
  } catch {
    return { status: 400, error: 'invalid_url_format' }
  }
}

/**
 * 先查 AI 访问权、再扣当天次数与全站预算（spend）：没有访问权的 candidates 不占预算；
 * 预算不够时把刚扣的 AI 次数退回去。
 * 返回 { ok: true, access } 或 { ok: false, status, error }。
 */
async function openAccess({ db, uid, action, skipsAi, spend }) {
  // 只读网页（noAi）不查也不扣 AI 次数；aiGate 为 null，前端不会误报「试用用完」
  const access = skipsAi ? { allowed: false, consumed: null, reason: null } : await checkAiAccess(db, uid)
  // candidates 是纯 AI 能力：无访问权直接拒绝（402 = 需付费 / 试用用完；401 = 需登录）
  if (action === 'candidates' && !access.allowed) {
    const status = { login_required: 401, account_banned: 403, quota_unavailable: 503, daily_exhausted: 429, monthly_exhausted: 429 }[access.reason] || 402
    return { ok: false, status, error: access.reason }
  }
  let daily
  try {
    daily = await spend(uid)
  } catch (err) {
    console.error('[ai-api] daily spend threw (fail-closed):', String(err))
    daily = { ok: false, status: 503, error: 'quota_unavailable' }
  }
  if (!daily.ok) {
    if (access.consumed) await refundAiAccess(db, uid, access.consumed, access)
    return daily
  }
  return { ok: true, access }
}

module.exports = { openAccess, checkAiAccess, refundAiAccess, extractSkipsAi, requestProblem }
