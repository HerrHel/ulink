/**
 * admin-core — 线上管理后台的登录、取数与写操作核心（真源；派生到 functions/admin-console/admin-core.js）
 *
 * 页面在独立域名（ADMIN_ORIGIN，EdgeOne Makers），请求经同源转发（admin-web/edge-functions）到本函数。
 * 日常用通行密钥（指纹 / 面容）登录：设备持有 + 生物验证，一步即两个因素。
 * 首次使用或指纹不可用时走两步，缺一不可：
 *   1) 邮箱验证码：只给 ADMIN_EMAIL 发，换回的 CloudBase 令牌经验签后 uid 必须等于 ADMIN_UID
 *      → 发「设备」凭证（30 天，HttpOnly Cookie，只发往 /admin-console）
 *   2) 验证器 6 位动态码（TOTP）→ 发「会话」凭证（2 小时，放在响应体里）
 * 写操作在会话之外，每次还要再验一次指纹（质询绑定这一项操作的完整内容）或一个没用过的动态码；操作种类固定，上限在数据库函数 admin_write 里。
 * 凭证用 AES-256-GCM 加密；更换 ADMIN_SESSION_SECRET 即可让所有设备立即下线。
 *
 * Cookie 只落在后台域名，主站没有；主站脚本直接请求本函数时 Origin 不同，一律 403。
 * 会话凭证仍**不放 Cookie / localStorage**，只存在后台页面的内存里，只带 Cookie 的请求一律 401。
 * 所有接口都是 POST，且 Origin 必须等于 ADMIN_ORIGIN。
 * 限流 / 审计 / 验签任何一环出错都拒绝（fail-closed）。
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, createPublicKey, randomBytes, randomInt, timingSafeEqual, verify } from 'node:crypto'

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
  /** 登录或写操作后给管理员发提醒邮件；发不出去只记日志，不影响结果 */
  notify(subject: string, text: string, limitMs?: number): Promise<void>
  /** 请 pay 按已确认的退款单号原路退款并登记；等不到回复时抛出（可能已退） */
  refund(refundNo: string): Promise<{ ok: boolean; error?: string; data?: unknown }>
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

type Kind = 'verify' | 'device' | 'session' | 'challenge'

type CookieKind = 'verify' | 'device'

const COOKIE: Record<CookieKind, string> = {
  verify: '__Secure-ulink_admin_v',
  device: '__Secure-ulink_admin_d',
}
export const TTL_SEC: Record<Kind, number> = { verify: 600, device: 30 * 86400, session: 2 * 3600, challenge: 120 }
const VIEWS = new Set(['overview', 'users', 'user', 'diag', 'orders', 'codes', 'feedback', 'feedback_image', 'errors'])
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

// ── 通行密钥（WebAuthn 断言校验）────────────────────────

const sha256 = (s: string | Buffer) => createHash('sha256').update(s).digest()
const B64 = /^[\w-]{1,2000}$/

/** 只收 ES256 / RS256 公钥（SPKI），其他一律 null */
export function readPasskey(spki: string) {
  try {
    const key = createPublicKey({ key: Buffer.from(spki, 'base64url'), format: 'der', type: 'spki' })
    const d = key.asymmetricKeyDetails
    const ok = (key.asymmetricKeyType === 'ec' && d?.namedCurve === 'prime256v1')
      || (key.asymmetricKeyType === 'rsa' && (d?.modulusLength ?? 0) >= 2048)
    return ok ? key : null
  } catch {
    return null
  }
}

export interface Assertion { id: string; clientData: string; authData: string; signature: string }

/** WebAuthn L2 §7.2：类型、质询、来源、域名哈希、本人在场 + 本人验证、签名，全部通过才算 */
export function verifyAssertion(a: Assertion, spki: string, challenge: Buffer, origin: string): boolean {
  const key = readPasskey(spki)
  if (!key) return false
  try {
    const clientData = Buffer.from(a.clientData, 'base64url')
    const authData = Buffer.from(a.authData, 'base64url')
    const c = JSON.parse(clientData.toString('utf8')) as Record<string, unknown>
    return c.type === 'webauthn.get' && c.challenge === challenge.toString('base64url') && c.origin === origin && c.crossOrigin !== true
      && authData.length >= 37 && authData.subarray(0, 32).equals(sha256(new URL(origin).hostname))
      && (authData[32] & 0x05) === 0x05
      && verify('sha256', Buffer.concat([authData, sha256(clientData)]), key, Buffer.from(a.signature, 'base64url'))
  } catch {
    return false
  }
}

// ── 写操作 ──────────────────────────────────────────────

type Args = Record<string, unknown>
export class InputError extends Error {}

const text = (v: unknown, re: RegExp, name: string) => {
  if (typeof v !== 'string' || !re.test(v)) throw new InputError(`${name}不对`)
  return v
}
const int = (v: unknown, min: number, max: number, name: string) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) throw new InputError(`${name}必须是 ${min}～${max} 的整数`)
  return v
}
const ID = /^[\w-]{1,80}$/
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const replyText = (v: unknown) => {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s) throw new InputError('请填写回信内容')
  if (s.length > 1000) throw new InputError('回信最多 1000 字')
  return s
}
/** 去掉易混的 I O 0 1，与 scripts/gen-redeem-codes.mjs 同格式 */
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
function newCodes(count: number): string[] {
  const out = new Set<string>()
  while (out.size < count) out.add(Array.from({ length: 8 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join(''))
  return [...out]
}

/** 每种操作：校验参数并只挑出需要的字段；title 用于提醒邮件 */
const OPS = new Map<string, { title: string; parse(a: Args): Args }>([
  ['grant', { title: '延长会员', parse: (a) => ({ uid: text(a.uid, ID, '用户 ID'), days: int(a.days, 1, 366, '天数') }) }],
  ['ban', { title: '封禁用户', parse: (a) => ({ uid: text(a.uid, ID, '用户 ID'), days: a.days === null ? null : int(a.days, 1, 3650, '天数') }) }],
  ['unban', { title: '解除封禁', parse: (a) => ({ uid: text(a.uid, ID, '用户 ID') }) }],
  ['mark_internal', { title: '标为内部账号', parse: (a) => ({ uid: text(a.uid, ID, '用户 ID') }) }],
  ['unmark_internal', { title: '取消内部账号标记', parse: (a) => ({ uid: text(a.uid, ID, '用户 ID') }) }],
  ['refund', { title: '登记退款', parse: (a) => ({ orderId: text(a.orderId, ID, '订单号'), cents: int(a.cents, 1, 100_000_000, '退款金额（分）') }) }],
  // cents 是页面上确认过的金额，只用来核对；实际退多少由订单算（admin_refund_begin）
  ['channel_refund', { title: '原路退款', parse: (a) => ({ orderId: text(a.orderId, ID, '订单号'), cents: int(a.cents, 1, 100_000_000, '退款金额（分）') }) }],
  ['codes', { title: '创建兑换码', parse: (a) => ({ plan: text(a.plan, ID, '套餐'), days: int(a.days, 1, 365, '有效期'), codes: newCodes(int(a.count, 1, 10, '数量')) }) }],
  ['resolve', { title: '标记异常收款已处理', parse: (a) => ({ orderId: text(a.orderId, ID, '订单号') }) }],
  ['void', { title: '作废兑换码', parse: (a) => ({ orderId: text(a.orderId, ID, '兑换码编号') }) }],
  ['reply', { title: '回复反馈', parse: (a) => ({ feedbackId: text(a.feedbackId, UUID, '反馈编号'), reply: replyText(a.reply) }) }],
])

/** admin_write 拒绝原因 → 中文 */
const REASONS: Record<string, string> = {
  daily_limit: '24 小时内的操作次数已达上限（30 次），急用请在电脑上操作',
  codes_daily_limit: '24 小时内最多创建 30 个兑换码',
  feedback_no_account: '这条反馈没有关联账号，或对方已注销，不能站内回信',
  user_not_found: '找不到这个用户',
  account_closed: '这个账号已注销，不能再操作',
  already_permanent: '该用户已是永久会员，无需延长',
  self_ban: '不能封禁自己的账号',
  not_banned: '该用户当前没有被封禁',
  already_internal: '这个账号已经是内部账号',
  not_internal: '这个账号没有标为内部账号',
  order_not_found: '找不到这笔微信 / 支付宝订单',
  not_paid: '这笔订单不是已支付状态',
  invalid_refund_amount: '退款金额不对',
  refund_exceeds_order: '累计退款超过了订单金额',
  already_refunded: '这笔订单已经退过款了',
  refund_pending: '这笔订单的原路退款还没确认结果，请先再点一次「原路退款」核对。确实要登记部分退款，请过 24 小时再操作',
  refund_amount_changed: '订单的可退金额已经变化，请刷新后重试',
  refund_daily_count: '24 小时内最多原路退款 5 笔，超出的请到商户后台退款后再登记',
  refund_daily_amount: '24 小时内原路退款合计不能超过 300 元，超出的请到商户后台退款后再登记',
  plan_inactive: '这个套餐已停用',
  not_unfulfilled: '这笔收款已经处理过了',
  code_not_pending: '这个兑换码已被使用、已作废或已过期',
}

/** 退款要等渠道，留给邮件的时间少；没发出去的由定时提醒兜底 */
const REFUND_MAIL_MS = 5000

// ── 异常收款提醒 ────────────────────────────────────────

/** 收了钱却没法发货的原因（settle_paid_order 写入）；uncertain 是对账连续查不到结果 */
const PAY_REASONS: Record<string, string> = {
  user_gone: '付款时账号已注销，会员没法发放，需要退款',
  refunded: '订单退款后又收到一笔付款，需要退款',
  amount_mismatch: '实付金额与订单不符，会员没有发放，请核对后退款',
  already_permanent: '对方已是永久会员，多付了一笔，需要退款',
  uncertain: '多次查询都没查到是否已付款，请到商户后台核对',
}

interface BillingAlert { key: string; order_id: string; channel: string; reason: string; channel_order_id: string | null; cents: number | null; at: string }

/**
 * 把还没提醒过的异常合成一封邮件。先发信后登记：发信失败会抛出，下一轮再发，宁可重复也不漏。
 * 邮件里不写用户邮箱。
 */
export async function sendBillingAlerts(ports: Pick<AdminPorts, 'rpc' | 'notify'>, origin: string): Promise<number> {
  const rows = await ports.rpc('list_billing_alerts', {})
  const list = (Array.isArray(rows) ? rows : []) as BillingAlert[]
  if (!list.length) return 0
  const items = list.map((a, i) => [
    `${i + 1}. ${PAY_REASONS[a.reason] ?? `无法发货（${a.reason}）`}`,
    `金额：${a.cents === null ? '未知' : `${(a.cents / 100).toFixed(2)} 元`}（${a.channel === 'wechat' ? '微信' : '支付宝'}）`,
    `时间：${new Date(a.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
    `订单号：${a.order_id}`,
    a.channel_order_id && `渠道单号：${a.channel_order_id}`,
  ].filter(Boolean).join('\n'))
  await ports.notify(`与链：有 ${list.length} 笔收款需要处理`,
    `${items.join('\n\n')}\n\n系统不会自动退款。请在微信或支付宝商户后台处理，再到 ${origin} 的订单页标记。`)
  await ports.rpc('mark_billing_alerts', { p_keys: list.map((a) => a.key) })
  return list.length
}

/**
 * 注销时没能自动删掉登录记录的账号：马上提醒一次，之后每天一次，删完即停。
 * 隐私政策写的是 3 个工作日；这里按 3 个自然日催，节假日调休也不会超期。邮件里不写用户邮箱。
 */
async function sendClosedAlert(ports: Pick<AdminPorts, 'rpc' | 'notify'>, origin: string): Promise<number> {
  const rows = await ports.rpc('list_closed_alerts', {})
  const list = (Array.isArray(rows) ? rows : []) as { key: string; at: string }[]
  if (!list.length) return 0
  const day = (ms: number) => new Date(ms).toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', month: 'long', day: 'numeric' })
  const first = Date.parse(list[0].at)
  await ports.notify(`与链：有 ${list.length} 个已注销账号待删除`,
    `有 ${list.length} 个账号已注销，书签等数据已清空，但登录记录没能自动删除（出错，或账号在封禁中），需要你手动删。\n\n最早注销：${day(first)}\n请在 ${day(first + 3 * DAY)} 前删除（隐私政策承诺 3 个工作日内移除）\n\n到 ${origin} 的用户页选「已注销」核对邮箱，再到云开发控制台的用户管理里删除。没删完之前，每天会再提醒一次。`)
  await ports.rpc('mark_billing_alerts', { p_keys: list.map((a) => a.key) })
  return 1
}

/**
 * 退款的两种遗留：超过半小时没确认结果（可能已退也可能没退），以及微信受理后又没退成（会员已扣、钱没到）。
 * 每次退款各提醒一次；重新发起后又卡住会再提醒。
 */
async function sendRefundAlerts(ports: Pick<AdminPorts, 'rpc' | 'notify'>, origin: string): Promise<number> {
  const rows = await ports.rpc('list_refund_alerts', {})
  const list = (Array.isArray(rows) ? rows : []) as { key: string; kind: string; order_id: string; refund_no: string; channel: string; cents: number | null; at: string; registered: boolean }[]
  if (!list.length) return 0
  const items = list.map((a, i) => [
    `${i + 1}. ${a.kind === 'failed'
      ? `微信受理后没有退成，钱没到用户手里${a.registered ? '，但会员已按退款处理' : ''}。请到微信商户平台处理`
      : '原路退款还没确认结果，可能已退也可能没退。请到后台对这笔订单再点一次「原路退款」核对，不会重复退钱'}`,
    `金额：${a.cents === null ? '未知' : `${(a.cents / 100).toFixed(2)} 元`}（${a.channel === 'wechat' ? '微信' : '支付宝'}）`,
    `时间：${new Date(a.at).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`,
    `订单号：${a.order_id}`,
    `退款单号：${a.refund_no}`,
  ].join('\n'))
  await ports.notify(`与链：有 ${list.length} 笔退款需要处理`, `${items.join('\n\n')}\n\n后台地址：${origin}`)
  await ports.rpc('mark_billing_alerts', { p_keys: list.map((a) => a.key) })
  return list.length
}

/** 定时任务唤起的全部提醒；一种失败不影响另一种，最后仍抛出，让任务记为失败 */
export async function sendAlerts(ports: Pick<AdminPorts, 'rpc' | 'notify'>, origin: string): Promise<number> {
  const done = await Promise.allSettled([sendBillingAlerts(ports, origin), sendClosedAlert(ports, origin), sendRefundAlerts(ports, origin)])
  const bad = done.find((r) => r.status === 'rejected')
  if (bad) throw bad.reason
  return done.reduce((n, r) => n + (r.status === 'fulfilled' ? r.value : 0), 0)
}

// ── 用户诊断 ────────────────────────────────────────────

/** admin_diag 的返回；events 里同类记录已按 10 分钟间隔合并 */
export interface Diag {
  created_at: string; last_active: string | null
  live: number; trashed: number; purged: number
  trial_used: number; trial_limit: number; pro: boolean
  errors7: number; dup_charges: number; fast_charges: number
  events: { kind: string; item: string; note: string; at: string; until: string; n: number; fields?: Record<string, number>; ai?: boolean }[]
}
export interface Alert { level: 'bad' | 'warn'; text: string }

const DAY = 86_400_000
/** 超过这么多条才算「大量」；初始示例书签只有十几条，不会误报 */
const MASS = 50

/** 把常见异常翻译成一句话。只描述看到的数据，不猜用户为什么这么做 */
export function diagnose(d: Diag, nowMs: number): Alert[] {
  const out: Alert[] = []
  const add = (level: Alert['level'], text: string) => { out.push({ level, text }) }
  const gone = d.trashed + d.purged
  const total = d.live + gone
  const biggest = (kinds: string[]) => Math.max(0, ...d.events.filter((e) => e.item === 'bookmarks' && kinds.includes(e.kind)).map((e) => e.n))
  const removed = biggest(['trash', 'purge'])

  if (biggest(['add']) >= MASS && d.live < total * 0.2) add('bad', `曾一次存入 ${biggest(['add'])} 条书签，现在只剩 ${d.live} 条`)
  else if (removed >= MASS && removed >= total * 0.3) add('bad', `曾在短时间内删除 ${removed} 条书签，现在还有 ${d.live} 条`)
  else if (d.live === 0 && gone > 0) add('warn', `现在没有书签：${gone} 条都已删除${d.purged ? `，其中 ${d.purged} 条是彻底删除` : ''}`)
  else if (total === 0) add('warn', '云端从来没有过书签，可能一直没同步成功')

  if (d.dup_charges > 0) add('bad', `同一次 AI 提问被重复扣了 ${d.dup_charges} 次`)
  else if (d.fast_charges >= 3) add('warn', `1 分钟内扣了 ${d.fast_charges} 次 AI，可能是重复扣次`)
  if (d.errors7 > 0) add('bad', `近 7 天有 ${d.errors7} 次报错`)
  if (!d.pro && d.trial_limit > 0 && d.trial_used >= d.trial_limit) add('warn', `${d.trial_limit} 次免费 AI 已用完`)

  const born = Date.parse(d.created_at)
  const last = d.last_active ? Date.parse(d.last_active) : born
  if (nowMs - born > 3 * DAY && last - born < DAY) add('warn', '注册当天之后，云端没有新的记录')
  return out
}

/** 依次匹配，先命中先算：国产浏览器与 Edge 的 User-Agent 里都带着 Chrome / Safari */
const BROWSERS: [RegExp, string][] = [
  [/MicroMessenger/i, '微信内打开'], [/Quark/i, '夸克'], [/VivoBrowser/i, 'vivo 浏览器'], [/HuaweiBrowser/i, '华为浏览器'],
  [/MiuiBrowser/i, '小米浏览器'], [/HeyTapBrowser/i, 'OPPO 浏览器'], [/SamsungBrowser/i, '三星浏览器'], [/UCBrowser/i, 'UC 浏览器'],
  [/QQBrowser|\bQQ\//i, 'QQ 浏览器'], [/\bEdg(?:e|A|iOS)?\//, 'Edge'], [/\bOPR\//, 'Opera'], [/Firefox|FxiOS/i, 'Firefox'],
  [/CriOS|Chrome\//, 'Chrome'], [/Safari\//, 'Safari'],
]

/** User-Agent → 「安卓手机 · 夸克」：只留设备类型与浏览器名，不带型号与版本 */
export function deviceName(ua: string): string {
  const os = /iPhone/.test(ua) ? 'iPhone' : /iPad/.test(ua) ? 'iPad'
    : /Android/.test(ua) ? (/Mobile/.test(ua) ? '安卓手机' : '安卓平板')
      : /Windows/.test(ua) ? 'Windows 电脑' : /Macintosh/.test(ua) ? 'Mac 电脑' : /CrOS/.test(ua) ? 'Chromebook' : /Linux/.test(ua) ? 'Linux 电脑' : '其他设备'
  const browser = BROWSERS.find(([re]) => re.test(ua))?.[1]
  return browser ? `${os} · ${browser}` : os
}

/** 同一种设备只留最近一次；取不到时返回 null，页面不显示这一块 */
export function summarizeDevices(rows: unknown): { name: string; at: string }[] | null {
  if (!Array.isArray(rows)) return null
  const latest = new Map<string, string>()
  for (const r of rows as { ua?: unknown; at?: unknown }[]) {
    if (typeof r?.ua !== 'string' || typeof r.at !== 'string') continue
    const name = deviceName(r.ua)
    const prev = latest.get(name)
    if (!prev || Date.parse(r.at) > Date.parse(prev)) latest.set(name, r.at)
  }
  return [...latest].map(([name, at]) => ({ name, at })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
}

// ── 请求处理 ────────────────────────────────────────────

export function createAdminHandler(c: AdminConfig, ports: AdminPorts, opts: { now?: () => number; minSendMs?: number } = {}) {
  const now = opts.now ?? Date.now
  const minSendMs = opts.minSendMs ?? 1500
  /** CloudBase SDK 会把库函数返回的 NULL 变成 {}：不还原就会把「没执行过」当成「已执行」，写操作全部假成功 */
  const rpc: AdminPorts['rpc'] = async (name, args) => {
    const v = await ports.rpc(name, args)
    return v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length === 0 ? null : v
  }

  const reply = (status: number, body: Record<string, unknown>, cookies: string[] = []): AdminResponse => ({ status, body, cookies })
  const fail = (status: number, error: string, cookies: string[] = []) => reply(status, { error }, cookies)
  /** consume_rate_limit 只认显式 true */
  const allow = async (key: string, limit: number, secs: number) =>
    (await rpc('consume_rate_limit', { p_key: `admin:${key}`, p_limit: limit, p_window_secs: secs })) === true
  const audit = (action: string) => rpc('fn_audit_write', {
    p_action: action, p_uid: c.uid, p_object_type: 'admin', p_object_id: null, p_ip_hash: null, p_detail: {},
  })

  // ── 通行密钥 ──
  /** 换 ADMIN_SESSION_SECRET 后旧通行密钥一起失效 */
  const epoch = createHmac('sha256', c.sessionSecret).update(`ulink-admin:passkey-epoch:${c.uid}`).digest('base64url')
  const passkey = (op: string, args: Args = {}) => rpc('admin_passkey', { p_op: op, p_epoch: epoch, p_args: args })
  /** 质询绑定用途：登录的断言不能拿去执行操作，操作 A 的断言不能执行操作 B */
  const writeBind = (b: Args) => sha256(JSON.stringify([b.op, b.opId, b.args])).toString('base64url')
  const newChallenge = (bind: string) => {
    const token = seal(c, 'challenge', bind, now())
    return reply(200, { token, challenge: sha256(token).toString('base64url'), rpId: new URL(c.origin).hostname })
  }

  /** 通过返回 null；质询 2 分钟内有效且只能用一次 */
  async function usePasskey(input: unknown, bind: string): Promise<AdminResponse | null> {
    const bad = () => fail(400, '指纹验证没有通过，请重试或改用动态码')
    if (!input || typeof input !== 'object') return bad()
    const p = input as Record<keyof Assertion | 'token', unknown>
    for (const v of [p.token, p.id, p.clientData, p.authData, p.signature]) if (typeof v !== 'string' || !B64.test(v)) return bad()
    const token = p.token as string
    if (unseal(c, 'challenge', token, now()) !== bind) return bad()
    const key = await passkey('find', { id: p.id })
    if (typeof key !== 'string') return fail(400, '这台设备的指纹没有绑定或已被移除，请改用动态码')
    const challenge = sha256(token)
    if (!verifyAssertion(p as Assertion, key, challenge, c.origin)) return bad()
    if (!await allow(`pk-used:${challenge.toString('base64url')}`, 1, 300)) return bad()
    await passkey('used', { id: p.id })
    return null
  }

  async function addPasskey(b: Args): Promise<AdminResponse> {
    if (typeof b.id !== 'string' || !B64.test(b.id) || typeof b.key !== 'string' || !B64.test(b.key) || !readPasskey(b.key)) {
      return fail(400, '这台设备的通行密钥类型不支持')
    }
    const name = typeof b.name === 'string' && b.name.trim() ? b.name.trim().slice(0, 40) : '未命名设备'
    if (typeof b.code !== 'string' || !/^\d{6}$/.test(b.code)) return fail(400, '请输入 6 位动态码')
    // 绑定新设备必须用动态码：只偷到已登录的页面不能给自己留后门
    const bad = await useTotp('op', 10, b.code)
    if (bad) return bad
    if (await passkey('add', { id: b.id, key: b.key, name, actor: c.uid }) !== true) return fail(409, '最多绑定 5 台设备，请先移除不用的')
    await notify('与链后台绑定了新的指纹设备', `设备：${name}`)
    return reply(200, {})
  }

  async function removePasskey(id: unknown): Promise<AdminResponse> {
    if (typeof id !== 'string' || await passkey('remove', { id, actor: c.uid }) !== true) return fail(404, '找不到这台设备')
    await notify('与链后台移除了指纹设备', '有一台设备的指纹登录被移除。')
    return reply(200, {})
  }

  async function passkeyLogin(input: unknown): Promise<AdminResponse> {
    const bad = await usePasskey(input, 'login')
    if (bad) return bad
    await audit('admin_login')
    await notify('与链后台登录提醒', '你的与链后台有一次指纹 / 面容登录。')
    return reply(200, { stage: 'ok', session: seal(c, 'session', '1', now()) }, [setCookie('device', seal(c, 'device', '1', now()))])
  }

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

  /** 校验并用掉一个动态码；通过返回 null。登录与写操作分开计次，但同一个码在两处合计只能用一次 */
  async function useTotp(bucket: string, perWindow: number, code: string): Promise<AdminResponse | null> {
    if (!await allow(bucket, perWindow, 900)) return fail(429, '尝试次数过多，请 15 分钟后再试')
    if (!await allow(`${bucket}-day`, 40, 86400)) return fail(429, '今天的尝试次数已用完，请明天再试')
    const step = matchTotp(c.totpSecret, code, now())
    if (step === null) return fail(400, '动态验证码不对')
    if (!await allow(`totp-used:${step}`, 1, 300)) return fail(400, '这个验证码已经用过，请等下一个')
    return null
  }

  async function notify(subject: string, what: string, limitMs?: number) {
    const when = new Date(now()).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })
    const body = `${what}\n时间：${when}（北京时间）\n\n如果不是你本人，请立即在电脑上重新生成密钥（docs/ADMIN_CONSOLE.md「紧急停用」）。`
    await ports.notify(subject, body, limitMs).catch((e) => console.error('[admin-console] notify:', e instanceof Error ? e.message : 'error'))
  }

  async function checkTotp(code: string): Promise<AdminResponse> {
    const bad = await useTotp('totp', 5, code)
    if (bad) return bad
    await audit('admin_login')
    await notify('与链后台登录提醒', '你的与链后台有一次登录。')
    return reply(200, { stage: 'ok', session: seal(c, 'session', '1', now()) })
  }

  /** 写操作的第一步（指纹）：参数先过一遍校验，再发绑定这项操作的质询 */
  async function write(b: Record<string, unknown>, challengeOnly = false): Promise<AdminResponse> {
    const spec = typeof b.op === 'string' ? OPS.get(b.op) : undefined
    if (!spec) return fail(404, '没有这个操作')
    if (typeof b.opId !== 'string' || !/^[\w-]{16,64}$/.test(b.opId)) return fail(400, '操作编号不对')
    if (!b.args || typeof b.args !== 'object') return fail(400, '参数不对')
    let args: Args
    try {
      args = spec.parse(b.args as Args)
      // 回信本身就是内容，不用再填原因
      const note = b.op === 'reply' ? spec.title : (b.args as Args).note
      args.note = typeof note === 'string' ? note.trim() : ''
      if (!args.note) throw new InputError('请填写原因或用途')
      if ((args.note as string).length > 200) throw new InputError('原因或用途最多 200 字')
    } catch (e) {
      if (e instanceof InputError) return fail(400, e.message)
      throw e
    }
    if (challengeOnly) return newChallenge(writeBind(b))
    // 上次已执行、只是没收到结果：直接返回结果，不必再确认一次
    const done = await rpc('admin_op_result', { p_op_id: b.opId })
    if (done) return reply(200, { data: done })
    if (!b.passkey && (typeof b.code !== 'string' || !/^\d{6}$/.test(b.code))) return fail(400, '请输入 6 位动态码')
    const bad = b.passkey ? await usePasskey(b.passkey, writeBind(b)) : await useTotp('op', 10, b.code as string)
    if (bad) return bad
    if (b.op === 'channel_refund') return channelRefund(b.opId, args)
    const r = (b.op === 'reply'
      ? await rpc('admin_reply_feedback', { p_actor: c.uid, p_op_id: b.opId, p_id: args.feedbackId, p_reply: args.reply })
      : await rpc('admin_write', { p_actor: c.uid, p_op_id: b.opId, p_op: b.op, p_args: args })) as Args | null
    if (r?.ok !== true) {
      const reason = REASONS[String(r?.reason)]
      if (!reason) throw new Error(`admin_write: ${String(r?.reason)}`)
      return fail(409, reason)
    }
    // 邮件里不写兑换码明文
    const d = r.detail as Args
    const facts = [
      b.op !== 'codes' && b.op !== 'void' && `用户：${r.email || '（无邮箱账号）'}`,
      d.count && `数量：${d.count} 个`,
      d.days && `天数：${d.days} 天`,
      b.op === 'ban' && `时长：${args.days === null ? '长期' : `${args.days} 天`}`,
      d.cents && `金额：${(Number(d.cents) / 100).toFixed(2)} 元（只登记，未打款）`,
      args.orderId && `编号：${args.orderId}`,
      args.reply ? `回信：${args.reply}` : `原因 / 用途：${args.note}`,
    ].filter(Boolean)
    await notify(`与链后台操作：${spec.title}`, [`后台执行了「${spec.title}」。`, ...facts].join('\n'))
    return reply(200, { data: r })
  }

  /**
   * 原路退款：先在数据库留下记录（同时查上限），再请 pay 退款；pay 退成后就地登记。
   * 没办成一律回 409 并说明原因：页面留在原处，重新确认即可重试，同一退款单号不会重复退钱。
   */
  async function channelRefund(opId: string, args: Args): Promise<AdminResponse> {
    const begun = await rpc('admin_refund_begin', { p_op_id: opId, p_order_id: args.orderId, p_cents: args.cents, p_note: args.note }) as Args | null
    if (begun?.ok !== true) {
      const reason = REASONS[String(begun?.reason)]
      if (!reason) throw new Error(`admin_refund_begin: ${String(begun?.reason)}`)
      return fail(409, reason)
    }
    const no = String(begun.refund_no)
    const out = await ports.refund(no).catch((e) => {
      console.error('[admin-console] refund:', no, e instanceof Error ? e.message : 'error')
      return { ok: false, error: '还没有收到退款结果，可能已经退了。请过半分钟再确认一次来核对，不会重复退钱', data: null }
    })
    const facts = [`金额：${(Number(args.cents) / 100).toFixed(2)} 元`, `订单号：${args.orderId}`, `退款单号：${no}`, `原因：${args.note}`]
    if (!out.ok) {
      const error = out.error || '退款没有完成，请到商户后台核对'
      await notify('与链后台操作：原路退款没有完成', [`后台发起了「原路退款」，但没有完成确认：${error}`, ...facts].join('\n'), REFUND_MAIL_MS)
      return fail(409, error)
    }
    await notify('与链后台操作：原路退款', ['后台执行了「原路退款」，渠道已受理，款项退回原付款账户。', ...facts].join('\n'), REFUND_MAIL_MS)
    return reply(200, { data: out.data })
  }

  async function read(view: string, b: Record<string, unknown>): Promise<AdminResponse> {
    const offset = b.offset === undefined ? 0 : b.offset
    const q = b.q === undefined ? '' : b.q
    const filter = b.filter === undefined ? 'all' : b.filter
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > 1_000_000
      || typeof q !== 'string' || q.length > 120 || !['all', 'pro', 'banned', 'internal', 'closed', 'unfulfilled'].includes(String(filter))) {
      return fail(400, '参数不对')
    }
    // 截图：q 是反馈编号，offset 是第几张
    if (view === 'feedback_image') {
      if (!UUID.test(q) || offset < 1 || offset > 3) return fail(400, '参数不对')
      const img = await rpc('admin_feedback_image', { p_id: q, p_n: offset })
      return img ? reply(200, { data: img }) : fail(404, '截图已删除')
    }
    const data = view === 'codes'
      ? await rpc('admin_codes', { p_offset: offset })
      : view === 'feedback' ? await rpc('admin_feedback', { p_offset: offset })
      : view === 'diag'
        ? await rpc('admin_diag', { p_uid: q })
        : await rpc('admin_read', { p_view: view, p_q: q, p_filter: filter, p_offset: offset })
    if ((view === 'user' || view === 'diag') && !data) return fail(404, '找不到这个用户')
    if (data === null || typeof data !== 'object') throw new Error('admin_read: unexpected result')
    if (view === 'diag') {
      // 设备单独取：取不到时诊断照常显示
      const [devices, active] = await Promise.all([
        rpc('admin_devices', { p_uid: q }).catch(() => null), rpc('admin_active', { p_uid: q }).catch(() => null)])
      return reply(200, { data: { ...data, alerts: diagnose(data as unknown as Diag, now()), devices: summarizeDevices(devices), active } })
    }
    // 没确认结果的退款单独取：取不到时详情照常显示
    if (view === 'user') {
      const refunds = await rpc('admin_refund_pending', { p_uid: q }).catch(() => null)
      return reply(200, { data: { ...data, refunds: Array.isArray(refunds) ? refunds : [] }, more: false })
    }
    // 转化统计单独取：取不到（如迁移还没应用）时概览照常显示
    if (view === 'overview') {
      const [funnel, active] = await Promise.all([rpc('admin_funnel', {}).catch(() => null), rpc('admin_active', {}).catch(() => null)])
      return reply(200, { data: { ...data, funnel, active }, more: false })
    }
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
      if (action === 'login-challenge') return newChallenge('login')
      if (action === 'passkey-login') return await passkeyLogin(req.body.passkey)
      const signedIn = new Map<unknown, () => Promise<AdminResponse>>([
        ['write', () => write(req.body)],
        ['write-challenge', () => write(req.body, true)],
        ['passkeys', async () => reply(200, { data: await passkey('list'), rpId: new URL(c.origin).hostname })],
        ['passkey-add', () => addPasskey(req.body)],
        ['passkey-remove', () => removePasskey(req.body.id)],
      ]).get(action)
      if (signedIn || (typeof action === 'string' && VIEWS.has(action))) {
        if (!session) return reply(401, { error: '登录已过期', stage })
        return signedIn ? await signedIn() : await read(action as string, req.body)
      }
      return fail(404, '没有这个接口')
    } catch (e) {
      console.error('[admin-console]', String(action), e instanceof Error ? e.message : 'error')
      return fail(503, '服务暂时不可用，请稍后再试')
    }
  }
}

export { createGatewayAuth } from './gateway-auth'
export { verifyCbToken } from './cb-auth'
