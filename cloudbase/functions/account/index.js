/**
 * account — 账号注销（数据清除）HTTP 云函数
 *
 * 背景：《个人信息保护法》第四十七条（删除权）。本产品原先**没有**任何注销入口，
 * 而法律文档已承诺「核验身份后 30 日内删除服务器数据」——若无实现即构成虚假承诺。
 *
 * 本函数提供**自助清除**能力：
 *   1) cb-auth 离线验签 → uid（证明「你是你」，不依赖客户端自述）
 *   2) list_user_image_paths → 删除该用户在对象存储中的全部上传图片
 *   3) purge_user_data → 删除 PG 内该用户的全部数据（幂等）
 *
 *   4) 用注销验证码换来的本人临时授权，删除 CloudBase auth 登录账号（2026-12-29，不需要管理密钥）
 *
 * 第 4 步没成功不影响注销结果：数据已清空，账号留给运营方人工删除，返回 accountPendingDeletion=true，
 * 并由 maintenance 唤起 admin-console 发邮件提醒。封禁中的账号一律走人工，防止注销后重新注册来解封。
 *
 * 注销前必须再验证一次是本人（2026-12-27）：只凭登录令牌就能清空数据的话，拿到没锁屏的设备或
 * 令牌的人一次请求即可删光。验证码发到账号邮箱，换回的 uid 必须等于令牌的 uid，因此邮箱由前端
 * 传入也冒充不了别人。
 *
 * 接口：POST / { "action": "purge_code", "email" }
 *   200 { ok, verificationId }   429 rate_limited   503 code_send_failed
 * 接口：POST / { "action": "purge", "email", "verificationId", "code" }
 *   403 reauth_required（没带验证码）/ code_invalid（不对、过期或不属于本账号）
 *   200 { ok, dataDeleted, imagesDeleted, imagesPending, imagesComplete, accountPendingDeletion }
 *   401 未登录 / 令牌无效
 *   503 上游故障（fail-closed，不谎报成功）
 *
 * 2026-11-30 新增匿名 PoW 通行证（docs/CSP_ANTIABUSE_DESIGN.md §4.3，无需登录）：
 *   POST / { "action": "pass_challenge", "scope": "check-link" }
 *     200 { ok, scope, pow: { challenge, difficulty, exp, jti, signature } }
 *   POST / { "action": "pass_redeem", "scope": "check-link", "solution": { ...pow, nonce } }
 *     200 { ok, pass, exp, q }   400 pow_invalid / invalid_scope   409 pow_replayed
 *   未配置 ABUSE_PASS_SECRET（≥32 字符）→ 503 pass_unavailable（fail-closed）
 */

const http = require('http')
const { verifyCbToken } = require('./cb-auth.js')
const { createGatewayAuth } = require('./gateway-auth.js')
const { parseAllowedOrigins, createCorsPolicy, sendJson, readJsonBody: readJsonBodyLimited, consumeRateLimit } = require('./http-kit.js')
// 匿名 PoW 通行证（真源 cloudbase/_shared/abuse-guard.ts / tier-gate.ts，派生件勿手改）
const { readPassSecrets, isPassScope, pickDifficulty, issuePassChallenge, redeemPass } = require('./abuse-guard.js')
const { rpcConsume } = require('./tier-gate.js')
const { deleteFiles } = require('./delete-files.js')

const ENV_ID = process.env.CLOUDBASE_ENV_ID || ''
const API_KEY = process.env.CLOUDBASE_APIKEY || ''
const ALLOWED_ORIGINS = parseAllowedOrigins(process.env.ALLOWED_ORIGINS)
const IMAGES_BUCKET = 'group-images'
const BODY_LIMIT = 4096

// CORS / JSON 响应 / 读 body：真源 cloudbase/_shared/http-kit.ts（build-fn-assets 派生）
const corsPolicy = createCorsPolicy({ allowedOrigins: ALLOWED_ORIGINS })
const isOriginAllowed = corsPolicy.isOriginAllowed
const corsHeaders = corsPolicy.headersFor
const readJsonBody = (req) => readJsonBodyLimited(req, BODY_LIMIT)

let _app = null
function getApp() {
  if (_app) return _app
  const cloudbase = require('@cloudbase/node-sdk')
  _app = cloudbase.init({ env: ENV_ID, accessKey: API_KEY })
  return _app
}

/**
 * 匿名通行证：签发挑战 / 兑换通行证。不需要登录（它本身就是匿名身份的来源）。
 * 防滥用靠 PoW 本身：签发挑战只写 3 个固定计数键（动态难度），兑换必须带有效解答，
 * jti 一次性消费。
 */
async function handlePass(body, res, cors) {
  const secrets = readPassSecrets(process.env)
  if (!secrets) {
    sendJson(res, 503, { error: 'pass_unavailable' }, cors)
    return
  }
  if (!isPassScope(body.scope)) {
    sendJson(res, 400, { error: 'invalid_scope' }, cors)
    return
  }
  const consume = rpcConsume(getApp().rdb())

  if (body.action === 'pass_challenge') {
    let difficulty
    try {
      difficulty = await pickDifficulty(consume, body.scope)
    } catch (e) {
      console.error('[account] pickDifficulty failed (fail-closed):', e && e.message)
      sendJson(res, 503, { error: 'quota_unavailable' }, cors)
      return
    }
    sendJson(res, 200, { ok: true, scope: body.scope, pow: issuePassChallenge(secrets, body.scope, difficulty) }, cors)
    return
  }

  const r = await redeemPass(secrets, body.scope, body.solution, consume)
  if (!r.ok) {
    sendJson(res, r.status, { error: r.error }, cors)
    return
  }
  sendJson(res, 200, { ok: true, pass: r.pass, exp: r.exp, q: r.q }, cors)
}

const str = (v, max) => (typeof v === 'string' && v.trim().length <= max ? v.trim() : '')

/**
 * 核对注销验证码；通过返回本人（可删除自己的账号），否则已写好响应并返回 null。限流 / 上游出错一律不放行。
 */
async function confirmOwner(body, uid, db, gateway, res, cors) {
  const email = str(body.email, 254)
  const id = str(body.verificationId, 2000)
  const code = str(body.code, 12)
  if (!email || !id || !code) {
    sendJson(res, 403, { error: 'reauth_required' }, cors)
    return null
  }
  if (!(await allow(db, `acct-close:verify:${uid}`, 10, 900, res, cors))) return null
  let owner
  try {
    owner = await gateway.verifyOwner(email, id, code)
  } catch (e) {
    console.error('[account] verify code failed:', e && e.message)
    sendJson(res, 503, { error: 'temporarily_unavailable' }, cors)
    return null
  }
  if (!owner || owner.uid !== uid) {
    sendJson(res, 403, { error: 'code_invalid' }, cors)
    return null
  }
  return owner
}

async function allow(db, key, limit, windowSecs, res, cors) {
  const verdict = await consumeRateLimit(db, key, limit, windowSecs, (e) => console.error('[account] rate limit failed:', e))
  if (verdict === 'ok') return true
  if (verdict === 'limited') sendJson(res, 429, { error: 'rate_limited' }, cors)
  else sendJson(res, 503, { error: 'temporarily_unavailable' }, cors)
  return false
}

const liveVerify = (header) => verifyCbToken(header, { envId: ENV_ID })
const liveGateway = createGatewayAuth({
  envId: ENV_ID,
  verifyToken: async (bearer) => {
    const r = await liveVerify(bearer)
    return r.ok ? r.uid : null
  },
})

/** 依赖可注入，便于测试 */
const createServer = ({ verify = liveVerify, gateway = liveGateway, app: getAppFn = getApp } = {}) => http.createServer(async (req, res) => {
  const origin = req.headers.origin || ''
  const cors = corsHeaders(origin)

  if (req.method === 'OPTIONS') {
    res.writeHead(isOriginAllowed(origin) ? 200 : 403, cors)
    res.end()
    return
  }
  if (req.method !== 'POST') {
    sendJson(res, 405, { error: 'method_not_allowed' }, { ...cors, Allow: 'POST' })
    return
  }
  if (!ENV_ID || !API_KEY) {
    sendJson(res, 503, { error: 'not_configured' }, cors)
    return
  }
  if (!isOriginAllowed(origin)) {
    sendJson(res, 403, { error: 'origin_not_allowed' }, cors)
    return
  }

  try {
    let body
    try {
      body = await readJsonBody(req)
    } catch (e) {
      sendJson(res, 400, { error: e.message === 'too_large' ? 'body_too_large' : 'invalid_json' }, cors)
      return
    }
    if (body.action === 'pass_challenge' || body.action === 'pass_redeem') {
      await handlePass(body, res, cors)
      return
    }
    if (body.action !== 'purge' && body.action !== 'purge_code') {
      sendJson(res, 400, { error: 'unknown_action' }, cors)
      return
    }

    // ① 鉴权：离线验签拿 uid（fail-closed）
    const auth = await verify(req.headers.authorization)
    if (!auth.ok) {
      sendJson(res, 401, { error: 'unauthorized' }, cors)
      return
    }
    const uid = auth.uid
    const started = Date.now()

    const app = getAppFn()
    const db = app.rdb()

    if (body.action === 'purge_code') {
      const email = str(body.email, 254)
      if (!/^[^\s@]+@[^\s@]+$/.test(email)) {
        sendJson(res, 400, { error: 'email_invalid' }, cors)
        return
      }
      if (!(await allow(db, `acct-close:send:${uid}`, 5, 3600, res, cors))) return
      try {
        sendJson(res, 200, { ok: true, verificationId: await gateway.sendCode(email) }, cors)
      } catch (e) {
        console.error('[account] send code failed:', e && e.message)
        sendJson(res, 503, { error: 'code_send_failed' }, cors)
      }
      return
    }

    // 再验证一次是本人，通过之前不碰任何数据
    const owner = await confirmOwner(body, uid, db, gateway, res, cors)
    if (!owner) return

    // ② 先取图片路径（purge 会删掉 groups，路径就找不回来了）
    let imagePaths = []
    let imagesListed = false
    try {
      const r = await db.rpc('list_user_image_paths', { p_uid: uid })
      if (!r.error && Array.isArray(r.data)) {
        imagePaths = r.data.filter((p) => typeof p === 'string' && p)
        imagesListed = true
      } else console.error('[account] list_user_image_paths failed:', r.error)
    } catch (e) {
      console.error('[account] list_user_image_paths failed:', e)
      // 不阻断：PG 数据必须删，图片可后补
    }

    // ③ 先删 PG 数据（关键路径）：purge 失败时用户可原样重试，且不会出现
    //    「图片已永久删除、书签/组仍在」的破图半成品状态。
    const purge = await db.rpc('purge_user_data', { p_uid: uid })
    if (purge.error) {
      console.error('[account] purge_user_data failed:', purge.error)
      sendJson(res, 503, { error: 'temporarily_unavailable' }, cors)
      return
    }

    // ④ 数据清空后删登录账号。必须在 ③ 之后：先删账号的话，清数据失败用户就没法重试了
    let accountDeleted = false
    try {
      const r = await db.rpc('closed_account_deletable', { p_uid: uid })
      if (r.error) throw r.error
      if (r.data === true) {
        await owner.deleteAccount()
        accountDeleted = true
      }
    } catch (e) {
      console.error('[account] delete auth account failed:', (e && e.message) || e)
    }

    // ⑤ 再删对象存储图片（best effort；失败只影响 imagesPending，不阻断注销）
    //    只留 15 秒：函数 30 秒超时，没删完的由每日 maintenance 补删（list_closed_account_images）。
    let imagesDeleted = 0
    if (imagePaths.length > 0) {
      const fileList = imagePaths.map((p) => `cloud://${ENV_ID}.${IMAGES_BUCKET}/${p}`)
      const r = await deleteFiles(app, fileList, Math.min(Date.now() + 15000, started + 25000))
      imagesDeleted = r.deleted
      if (r.error) console.error('[account] deleteFile failed:', r.error)
    }

    // ⑥ 每日备份里的旧记录（best effort）：分批清，没清完的由每日 maintenance 接着清
    try {
      const until = Math.min(Date.now() + 8000, started + 25000)
      while (Date.now() < until) {
        const r = await db.rpc('purge_backup_step', { p_uid: uid })
        if (r.error) throw r.error
        if (!r.data || !r.data.more) break
      }
    } catch (e) {
      console.error('[account] purge_backup_step failed:', e)
    }

    sendJson(
      res,
      200,
      {
        ok: true,
        dataDeleted: purge.data && purge.data.ok === true,
        imagesDeleted,
        imagesPending: Math.max(0, imagePaths.length - imagesDeleted),
        // false = 还有图片没删（或没查到清单），由每日任务补删，前端据此提示
        imagesComplete: imagesListed && imagesDeleted >= imagePaths.length,
        // true = 登录账号没能当场删掉，留给运营方人工删除
        accountPendingDeletion: !accountDeleted,
      },
      cors,
    )
  } catch (e) {
    console.error('[account] unhandled:', e)
    sendJson(res, 500, { error: 'internal_error' }, cors)
  }
})

module.exports = { createServer }

if (require.main === module) {
  const PORT = Number(process.env.PORT) || 9000
  createServer().listen(PORT, () => {
    console.log('[account] listening on :' + PORT)
  })
}
