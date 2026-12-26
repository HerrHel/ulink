/**
 * turn-billing.ts — mimo-chat 按「一次用户提问」计次：标识校验与请求归类（纯逻辑）
 *
 * 一次提问在客户端可能发出多次 mimo-chat 请求（查询改写、主对话、Agent 续轮、批量补齐的各批），
 * 都带同一个 X-Ulink-Turn-Id，只扣一次次数。「是否已扣」登记在库里（charge_ai_turn）。
 *
 * 标识由客户端给，不能单凭它放行：否则改过的客户端可以让一次扣费盖住十几个不同的问题。
 * 2026-12-26 起服务端按请求内容归类、分别限量（迁移 20261227000001），一次扣费只含一个主提问。
 * 以下上限的真源在迁移里，这里供守卫测试引用。
 */
import { createHash } from 'node:crypto'
import { isHelperPrompt } from '../../src/contracts/aiHelperPrompts/index'

/** 工具续轮：客户端最多 4 轮 */
export const MAX_FOLLOWUPS_PER_TURN = 4
/** 辅助任务：查询改写 1 + 批量补齐 / 整理 6 批 */
export const MAX_HELPERS_PER_TURN = 7

const TURN_ID_RE = /^[A-Za-z0-9_-]{8,64}$/

/** 只接受 8~64 位安全字符，其余一律当作没带（照常扣次数） */
export function sanitizeTurnId(raw: unknown): string | null {
  const s = Array.isArray(raw) ? raw[0] : raw
  return typeof s === 'string' && TURN_ID_RE.test(s) ? s : null
}

export type TurnRequestKind = 'question' | 'followup' | 'helper'

/**
 * 请求归类（入参为 validateChatBody 通过后的请求体）。
 * - followup：最后一条是工具结果；
 * - helper：只有「系统提示词 + 用户内容」两条、不带工具、非流式，且系统提示词与约定原文一致；
 * - question：其余全部。fp 是整份消息的指纹，网络重试内容不变，仍算同一个提问。
 */
export function classifyTurnRequest(payload: { messages: unknown; stream?: unknown; tools?: unknown }): { kind: TurnRequestKind; fp: string | null } {
  const messages = (Array.isArray(payload.messages) ? payload.messages : []) as Array<{ role?: unknown; content?: unknown }>
  if (messages[messages.length - 1]?.role === 'tool') return { kind: 'followup', fp: null }
  const [system, user] = messages
  if (
    messages.length === 2 && payload.stream !== true && payload.tools === undefined &&
    system.role === 'system' && typeof system.content === 'string' &&
    user.role === 'user' && typeof user.content === 'string' &&
    isHelperPrompt(system.content)
  ) return { kind: 'helper', fp: null }
  return { kind: 'question', fp: createHash('sha256').update(JSON.stringify(messages)).digest('hex') }
}
