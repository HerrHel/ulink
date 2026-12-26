/**
 * internal-call.ts — 云函数之间互相调用的签名（零依赖纯逻辑）
 *
 * 定时任务要唤起 pay（对账）与 admin-console（提醒邮件），而这两个函数都挂在公网网关上。
 * 用各函数本来就有的 CLOUDBASE_APIKEY 做 HMAC，不新增密钥；签名绑定用途与时间，5 分钟内有效。
 */
import { createHmac, timingSafeEqual } from 'node:crypto'

export const INTERNAL_HEADER = 'x-ulink-internal'
const TTL_MS = 5 * 60_000

const mac = (secret: string, purpose: string, ts: string) =>
  createHmac('sha256', secret).update(`ulink-internal:v1:${purpose}:${ts}`).digest()

export function signInternal(secret: string, purpose: string, nowMs = Date.now()): string {
  if (!secret) throw new Error('internal_secret_missing')
  return `${nowMs}.${mac(secret, purpose, String(nowMs)).toString('hex')}`
}

/** 缺密钥、格式不对、过期、用途不符一律 false */
export function verifyInternal(secret: string, purpose: string, header: unknown, nowMs = Date.now()): boolean {
  const m = typeof header === 'string' ? /^(\d{13})\.([0-9a-f]{64})$/.exec(header) : null
  if (!secret || !m || Math.abs(nowMs - Number(m[1])) > TTL_MS) return false
  return timingSafeEqual(Buffer.from(m[2], 'hex'), mac(secret, purpose, m[1]))
}
