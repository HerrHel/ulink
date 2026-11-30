/**
 * turn-billing.ts — mimo-chat 按「一次用户提问」计次（2026-11-29 token 审计，零依赖纯逻辑）
 *
 * 背景：一次提问在客户端可能发出多次 mimo-chat 请求——查询改写 1 次、主对话 1 次、
 * Agent 工具续轮最多 4 次。旧实现每个请求都扣 1 次试用 / 1 次每日·每月次数，
 * 用户眼里的「一次」实际被扣 2~6 次（免费 30 次试用可能 5 次提问就见底）。
 *
 * 做法：客户端对同一次提问的所有请求带同一个 X-Ulink-Turn-Id。服务端第一次请求照常扣次数，
 * 记下 (uid, turnId)；后续请求在有效期与次数上限内不再扣次数（token 预扣照旧按请求走，
 * 成本仍有界）。第一次请求失败退还次数时同时撤销登记，下一次请求重新扣。
 *
 * 防滥用：一次扣费最多覆盖 MAX_REQUESTS_PER_TURN 个请求、TURN_TTL_MS 内有效；条目上限
 * MAX_ENTRIES，满了淘汰最早的。登记只在本实例内存：多实例时落到别的实例的续轮会再扣一次，
 * 即最坏退化为旧行为（多扣），绝不会少扣。
 */

/** 一次扣费最多覆盖的请求数：改写 1 + 主对话 1 + 续轮 4 */
export const MAX_REQUESTS_PER_TURN = 6
/** 一次提问的有效期：Agent 多轮最长约数分钟，留足余量 */
export const TURN_TTL_MS = 10 * 60 * 1000
/** 内存条目上限（单实例） */
export const MAX_ENTRIES = 5000

const TURN_ID_RE = /^[A-Za-z0-9_-]{8,64}$/

/** 只接受 8~64 位安全字符，其余一律当作没带（照常扣次数） */
export function sanitizeTurnId(raw: unknown): string | null {
  const s = Array.isArray(raw) ? raw[0] : raw
  return typeof s === 'string' && TURN_ID_RE.test(s) ? s : null
}

interface TurnEntry {
  at: number
  used: number
  /** 首个请求是否按免费试用扣的（覆盖请求沿用同一档位：试用不走每日次数与 token 预扣） */
  trial: boolean
}

export class TurnBillingLedger {
  private entries = new Map<string, TurnEntry>()

  constructor(private now: () => number = Date.now) {}

  private key(uid: string, turnId: string): string {
    return `${uid}:${turnId}`
  }

  /**
   * 本请求是否已被同一次提问的先前扣费覆盖。覆盖时计一次使用并返回首个请求的档位；
   * 过期或超过上限返回 null（调用方照常扣费后再 register）。
   */
  claim(uid: string | null, turnId: string | null): { trial: boolean } | null {
    if (!uid || !turnId) return null
    const k = this.key(uid, turnId)
    const e = this.entries.get(k)
    if (!e) return null
    if (this.now() - e.at > TURN_TTL_MS || e.used >= MAX_REQUESTS_PER_TURN) {
      this.entries.delete(k)
      return null
    }
    e.used += 1
    return { trial: e.trial }
  }

  /** 扣费成功后登记（本次请求算第 1 个） */
  register(uid: string | null, turnId: string | null, trial: boolean): void {
    if (!uid || !turnId) return
    if (this.entries.size >= MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value
      if (oldest !== undefined) this.entries.delete(oldest)
    }
    this.entries.set(this.key(uid, turnId), { at: this.now(), used: 1, trial })
  }

  /** 扣费请求失败退还次数时撤销登记，下一个请求重新扣 */
  revoke(uid: string | null, turnId: string | null): void {
    if (!uid || !turnId) return
    this.entries.delete(this.key(uid, turnId))
  }

  get size(): number {
    return this.entries.size
  }
}
