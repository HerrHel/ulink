/**
 * turn-billing.ts — mimo-chat 按「一次用户提问」计次：客户端标识校验（零依赖纯逻辑）
 *
 * 一次提问在客户端可能发出多次 mimo-chat 请求（查询改写、主对话、Agent 续轮、批量补齐的各批），
 * 都带同一个 X-Ulink-Turn-Id，只扣一次次数。「是否已扣」登记在库里（charge_ai_turn，
 * 迁移 20261225000001）：原先只记在实例内存，并发请求分到不同实例时会重复扣。
 */

/** 一次扣费最多覆盖的请求数：对话 6（改写 1 + 主对话 1 + 续轮 4）+ 批量补齐 6 批。真源在迁移的 charge_ai_turn 里，这里供客户端分批上限的守卫测试引用 */
export const MAX_REQUESTS_PER_TURN = 12

const TURN_ID_RE = /^[A-Za-z0-9_-]{8,64}$/

/** 只接受 8~64 位安全字符，其余一律当作没带（照常扣次数） */
export function sanitizeTurnId(raw: unknown): string | null {
  const s = Array.isArray(raw) ? raw[0] : raw
  return typeof s === 'string' && TURN_ID_RE.test(s) ? s : null
}
