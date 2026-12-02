/**
 * weak-ip.ts — 客户端 IP「弱信号」（真源；2026-12-01 收口原先 7 处 clientIp() 复制片段）
 *
 * ⚠️ CloudBase 网关不回填可信客户端 IP，x-real-ip / X-Forwarded-For 都可由调用方伪造
 * （2026-10-30 线上实测）。这里拿到的值**只能**用作：
 *   - 给不伪造请求头的正常用户做产品限额（与匿名通行证 / 全局桶叠加，不能单独当硬闸）；
 *   - 日志与人工研判。
 * 任何配额都不得以它为唯一键（docs/CSP_ANTIABUSE_DESIGN.md §4.1）。
 *
 * 取法（与原各函数副本一致）：优先 x-real-ip；否则取 XFF **最后一跳**（网关把真实来源追加在链尾，
 * 比第一跳更难伪造，但网关不回填时仍不可信）；再退回 cf-connecting-ip / socket 地址。
 * 由 scripts/build-fn-assets.mjs 派生到各函数目录，**不要手改派生件**。
 */
import { createHash } from 'node:crypto'

export interface WeakIpRequest {
  headers: Record<string, string | string[] | undefined>
  socket?: { remoteAddress?: string | null } | null
}

function header(req: WeakIpRequest, name: string): string {
  const v = req.headers[name]
  return Array.isArray(v) ? v[0] || '' : v || ''
}

export function weakClientIp(req: WeakIpRequest): string {
  const real = header(req, 'x-real-ip').trim()
  if (real) return real
  const hops = header(req, 'x-forwarded-for').split(',').map((s) => s.trim()).filter(Boolean)
  if (hops.length) return hops[hops.length - 1]
  return header(req, 'cf-connecting-ip') || req.socket?.remoteAddress || 'unknown'
}

/** sha256(ip|盐) 十六进制：与原各函数 `sha256Hex(clientIp(req) + '|' + IP_HASH_SALT)` 完全一致 */
export function weakIpHash(req: WeakIpRequest, salt: string): string {
  return createHash('sha256').update(weakClientIp(req) + '|' + salt, 'utf8').digest('hex')
}
