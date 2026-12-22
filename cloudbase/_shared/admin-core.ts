/**
 * admin-core — 线上只读管理后台的登录与取数核心（真源；派生到 functions/admin-console/admin-core.js）
 *
 * 登录两步，缺一不可：
 *   1) 邮箱验证码：只给 ADMIN_EMAIL 发，换回的 CloudBase 令牌经验签后 uid 必须等于 ADMIN_UID
 *      → 发「设备」凭证（30 天，HttpOnly Cookie，只发往 /admin-console）
 *   2) 验证器 6 位动态码（TOTP）→ 发「会话」凭证（2 小时，放在响应体里）
 * 凭证用 AES-256-GCM 加密；更换 ADMIN_SESSION_SECRET 即可让所有设备立即下线。
 *
 * 后台与主站同域（ulink.ren/admin-console），主站脚本发出的请求会自动带上 Cookie，Origin 也相同。
 * 因此会话凭证**绝不能放 Cookie / localStorage**：它只存在后台页面的内存里，主站页面拿不到，
 * 只带 Cookie 的请求一律 401。配合 COOP + frame-ancestors 'none'（page.js），主站也碰不到后台窗口。
 * 所有接口都是 POST，且 Origin 必须等于 ADMIN_ORIGIN。
 * 限流 / 审计 / 验签任何一环出错都拒绝（fail-closed）。
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

export interface AdminConfig {
  origin: string
  uid: string
  email: string
  /** Base32 */
  totpSecret: string
  /** ≥32 字符 */
  sessionSecret: string
}

export interface AdminPorts {
  /** 发邮箱验证码，返回 verification_id */
  sendCode(email: string): Promise<string>
  /** 校验验证码并登录，返回**已验签**的 uid；验证码不对返回 null */
  verifyCode(email: string, verificationId: string, code: string): Promise<string | null>
  /** 调数据库 RPC；出错必须抛出 */
  rpc(name: string, args: Record<string, unknown>): Promise<unknown>
  /** 登录成功后给管理员发提醒邮件；发不出去只记日志，不挡登录 */
  notifyLogin(at: Date): Promise<void>
}

export interface AdminRequest {
  origin: string | undefined
  cookie: string | undefined
  body: Record<string, unknown>
}

export interface AdminResponse {
  status: number
  body: Record<string, unknown>
  cookies: string[]
}

type Kind = 'verify' | 'device' | 'session'

type CookieKind = Exclude<Kind, 'session'>

const COOKIE: Record<CookieKind, string> = {
  verify: '__Secure-ulink_admin_v',
  device: '__Secure-ulink_admin_d',
}
export const TTL_SEC: Record<Kind, number> = { verify: 600, device: 30 * 86400, session: 2 * 3600 }
const VIEWS = new Set(['overview', 'users', 'user', 'orders', 'feedback', 'errors'])
const PAGE = 50
/** 验证码凭证补齐到固定长度：避免从密文长短看出邮箱是否正确 */
const VERIFY_PAD = 2000

// ── 配置 ────────────────────────────────────────────────

/** 任何一项缺失 / 太弱都返回 null，函数整体 503 */
export function readAdminConfig(env: Record<string, string | undefined>): AdminConfig | null {
  const c: AdminConfig = {
    origin: env.ADMIN_ORIGIN || '',
    uid: (env.ADMIN_UID || '').trim(),
    email: (env.ADMIN_EMAIL || '').trim().toLowerCase(),
    totpSecret: (env.ADMIN_TOTP_SECRET || '').trim(),
    sessionSecret: env.ADMIN_SESSION_SECRET || '',
  }
  const ok = /^https:\/\/[^/]+$/.test(c.origin) && c.uid && c.email.includes('@')
    && base32Decode(c.totpSecret).length >= 20 && c.sessionSecret.length >= 32
  return ok ? c : null
}

// ── 动态验证码（RFC 6238：SHA-1 / 30 秒 / 6 位，验证器应用通用参数）──

export function base32Decode(s: string): Buffer {
  const out: number[] = []
  let bits = 0
  let value = 0
  for (const ch of s.toUpperCase().replace(/=+$/, '')) {
    const i = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(ch)
    if (i < 0) return Buffer.alloc(0)
    value = ((value << 5) | i) & 0xfff
    bits += 5
    if (bits >= 8) {
      bits -= 8
      out.push((value >> bits) & 0xff)
    }
  }
  return Buffer.from(out)
}

export function totpAt(secret: string, step: number): string {
  const msg = Buffer.alloc(8)
  msg.writeBigUInt64BE(BigInt(step))
  const mac = createHmac('sha1', base32Decode(secret)).update(msg).digest()
  const n = mac.readUInt32BE(mac[19] & 0xf) & 0x7fffffff
  return String(n % 1_000_000).padStart(6, '0')
}

const same = (a: string, b: string) => {
  const x = createHash('sha256').update(a).digest()
  const y = createHash('sha256').update(b).digest()
  return timingSafeEqual(x, y)
}

/** 命中的时间步（允许前后各差 30 秒），不对返回 null */
export function matchTotp(secret: string, code: string, nowMs: number): number | null {
  const step = Math.floor(nowMs / 30000)
  let hit: number | null = null
  for (const s of [step - 1, step, step + 1]) if (same(totpAt(secret, s), code)) hit = s
  return hit
}

// ── 凭证 ────────────────────────────────────────────────

/** 密钥绑定用途与管理员 uid：设备凭证不能冒充会话，换管理员后旧凭证全部失效 */
const keyFor = (c: AdminConfig, kind: Kind) =>
  createHmac('sha256', c.sessionSecret).update(`ulink-admin:${kind}:${c.uid}`).digest()

export function seal(c: AdminConfig, kind: Kind, data: string, nowMs: number): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', keyFor(c, kind), iv)
  const plain = JSON.stringify({ exp: nowMs + TTL_SEC[kind] * 1000, data })
  const body = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()])
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64url')
}

export function unseal(c: AdminConfig, kind: Kind, token: string | undefined, nowMs: number): string | null {
  if (!token) return null
  try {
    const raw = Buffer.from(token, 'base64url')
    const d = createDecipheriv('aes-256-gcm', keyFor(c, kind), raw.subarray(0, 12), { authTagLength: 16 })
    d.setAuthTag(raw.subarray(12, 28))
    const p = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString('utf8'))
    return typeof p.exp === 'number' && p.exp > nowMs && typeof p.data === 'string' ? p.data : null
  } catch {
    return null
  }
}

function readCookies(header: string | undefined): Record<string, string> {
  const out: Record<string, string> = {}
  for (const part of (header || '').split(';')) {
    const i = part.indexOf('=')
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim()
  }
  return out
}

const setCookie = (kind: CookieKind, value: string) =>
  `${COOKIE[kind]}=${value}; Path=/admin-console; Max-Age=${value ? TTL_SEC[kind] : 0}; Secure; HttpOnly; SameSite=Strict`

// ── 请求处理 ────────────────────────────────────────────

export function createAdminHandler(c: AdminConfig, ports: AdminPorts, opts: { now?: () => number; minSendMs?: number } = {}) {
  const now = opts.now ?? Date.now
  const minSendMs = opts.minSendMs ?? 1500

  const reply = (status: number, body: Record<string, unknown>, cookies: string[] = []): AdminResponse => ({ status, body, cookies })
  const fail = (status: number, error: string, cookies: string[] = []) => reply(status, { error }, cookies)
  /** consume_rate_limit 只认显式 true */
  const allow = async (key: string, limit: number, secs: number) =>
    (await ports.rpc('consume_rate_limit', { p_key: `admin:${key}`, p_limit: limit, p_window_secs: secs })) === true
  const audit = (action: string) => ports.rpc('fn_audit_write', {
    p_action: action, p_uid: c.uid, p_object_type: 'admin', p_object_id: null, p_ip_hash: null, p_detail: {},
  })

  async function sendCode(email: string): Promise<AdminResponse> {
    // 邮箱不对也给同样的回答，不直接告诉对方管理员邮箱是哪个
    const pad = new Promise((r) => { setTimeout(r, minSendMs) })
    let id = ''
    if (same(email, c.email)) {
      if (!await allow('send', 5, 3600)) return fail(429, '验证码发送太频繁，请一小时后再试')
      id = await ports.sendCode(c.email)
    }
    await pad
    const token = seal(c, 'verify', JSON.stringify({ id }).padEnd(VERIFY_PAD), now())
    return reply(200, { stage: 'code' }, [setCookie('verify', token)])
  }

  async function checkCode(cookies: Record<string, string>, code: string): Promise<AdminResponse> {
    const raw = unseal(c, 'verify', cookies[COOKIE.verify], now())
    if (!raw) return fail(400, '验证码已过期，请重新获取')
    const { id } = JSON.parse(raw) as { id: string }
    if (!id) return fail(400, '验证码不对')
    if (!await allow('code', 10, 900)) return fail(429, '尝试次数过多，请 15 分钟后再试')
    const uid = await ports.verifyCode(c.email, id, code)
    if (!uid) return fail(400, '验证码不对')
    if (!same(uid, c.uid)) return fail(403, '这个账号不是管理员')
    await audit('admin_device')
    return reply(200, { stage: 'totp' }, [setCookie('device', seal(c, 'device', '1', now())), setCookie('verify', '')])
  }

  async function checkTotp(code: string): Promise<AdminResponse> {
    if (!await allow('totp', 5, 900)) return fail(429, '尝试次数过多，请 15 分钟后再试')
    if (!await allow('totp-day', 40, 86400)) return fail(429, '今天的尝试次数已用完，请明天再试')
    const step = matchTotp(c.totpSecret, code, now())
    if (step === null) return fail(400, '动态验证码不对')
    // 同一个码只能用一次，防止被旁人看到后立刻复用
    if (!await allow(`totp-used:${step}`, 1, 300)) return fail(400, '这个验证码已经用过，请等下一个')
    await audit('admin_login')
    await ports.notifyLogin(new Date(now())).catch((e) => console.error('[admin-console] notify:', e instanceof Error ? e.message : 'error'))
    return reply(200, { stage: 'ok', session: seal(c, 'session', '1', now()) })
  }

  async function read(view: string, b: Record<string, unknown>): Promise<AdminResponse> {
    const offset = b.offset === undefined ? 0 : b.offset
    const q = b.q === undefined ? '' : b.q
    const filter = b.filter === undefined ? 'all' : b.filter
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 1_000_000
      || typeof q !== 'string' || q.length > 120 || !['all', 'pro', 'banned'].includes(String(filter))) {
      return fail(400, '参数不对')
    }
    const data = await ports.rpc('admin_read', { p_view: view, p_q: q, p_filter: filter, p_offset: offset })
    if (view === 'user' && !data) return fail(404, '找不到这个用户')
    if (data === null || typeof data !== 'object') throw new Error('admin_read: unexpected result')
    const more = Array.isArray(data) && data.length > PAGE
    return reply(200, { data: more ? data.slice(0, PAGE) : data, more })
  }

  return async function handle(req: AdminRequest): Promise<AdminResponse> {
    if (req.origin !== c.origin) return fail(403, '来源不对')
    const cookies = readCookies(req.cookie)
    const device = unseal(c, 'device', cookies[COOKIE.device], now()) !== null
    const session = device && typeof req.body.session === 'string'
      && unseal(c, 'session', req.body.session, now()) !== null
    const stage = session ? 'ok' : device ? 'totp' : 'email'
    const { action, code, email } = req.body
    try {
      if (action === 'status') return reply(200, { stage })
      if (action === 'logout') return reply(200, { stage: 'email' }, (Object.keys(COOKIE) as CookieKind[]).map((k) => setCookie(k, '')))
      if (action === 'send') {
        return typeof email === 'string' && email.length <= 200 ? await sendCode(email.trim().toLowerCase()) : fail(400, '请输入邮箱')
      }
      if (action === 'code' || action === 'totp') {
        if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return fail(400, '请输入 6 位数字')
        if (action === 'code') return await checkCode(cookies, code)
        return device ? await checkTotp(code) : reply(401, { error: '请先验证邮箱', stage })
      }
      if (typeof action === 'string' && VIEWS.has(action)) {
        return session ? await read(action, req.body) : reply(401, { error: '登录已过期', stage })
      }
      return fail(404, '没有这个接口')
    } catch (e) {
      console.error('[admin-console]', String(action), e instanceof Error ? e.message : 'error')
      return fail(503, '服务暂时不可用，请稍后再试')
    }
  }
}

// ── CloudBase 邮箱验证码登录 ─────────────────────────────

export interface GatewayDeps {
  envId: string
  /** cb-auth 验签：令牌 → uid */
  verifyToken(bearer: string): Promise<string | null>
  fetch?: typeof fetch
}

/** 与 js-sdk 的 signInWithOtp / verifyOtp 走同一组接口 */
export function createGatewayAuth(d: GatewayDeps): Pick<AdminPorts, 'sendCode' | 'verifyCode'> {
  const base = `https://${d.envId}.api.tcloudbasegateway.com/auth/v1`
  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await (d.fetch ?? fetch)(`${base}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: d.envId, ...body }),
      signal: AbortSignal.timeout(8000),
    })
    const json = await res.json().catch(() => ({})) as Record<string, unknown>
    return { ok: res.ok, status: res.status, json }
  }
  return {
    async sendCode(email) {
      const r = await post('verification', { email, usage: 'email', target: 'USER' })
      const id = r.json.verification_id
      if (!r.ok || typeof id !== 'string' || !id) throw new Error(`send code: ${r.status} ${String(r.json.error || '')}`)
      return id
    },
    async verifyCode(email, verificationId, code) {
      const v = await post('verification/verify', { verification_id: verificationId, verification_code: code })
      if (v.status >= 500) throw new Error(`verify code: ${v.status}`)
      const token = v.json.verification_token
      if (!v.ok || typeof token !== 'string') return null
      const s = await post('signin', { username: email, verification_token: token })
      const access = s.json.access_token
      if (!s.ok || typeof access !== 'string') throw new Error(`signin: ${s.status} ${String(s.json.error || '')}`)
      return d.verifyToken(`Bearer ${access}`)
    },
  }
}

export { verifyCbToken } from './cb-auth'
