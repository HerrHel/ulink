/**
 * chatHistoryReplay — 把会话轮次还原成发给模型的 history（自 useAiChatSubmit 拆出，纯函数）
 *
 * 规则（与拆分前逐字一致）：
 *   - 跳过 loading 中的轮次与 excludeIds（本轮 assistant 占位 + 本轮 user：其内容会作为 query 再发一次，
 *     进 history 会双份注入）；
 *   - user 轮回放 promptContent（含附件结构化前缀），无则回放原文；
 *   - assistant 轮有工具链时还原 assistant(tool_calls) → tool(结果) → assistant(结论) 协议序列，
 *     多轮对话不再对已执行的工具结果失忆；tool 结果统一过 sanitizeToolResult 并补状态标记；
 *   - 助手回放限长 3500；用户轮限长 3800（与发送上限一致：问题在末尾，截短会把问题本身截掉），
 *     都低于 mimo-guard 单条 4000 字符硬上限。
 */
import { sanitizeToolResult, type MiMoChatMessage } from './mimoClient.js'
import { inferToolExecStatus, formatToolResultForModel } from './toolResult.js'
import type { ChatTurn } from './chatSessions.js'

export const REPLAY_MSG_MAX_LEN = 3500
export const REPLAY_USER_MAX_LEN = 3800

const replayText = (s: string) => (s || '').slice(0, REPLAY_MSG_MAX_LEN)

export function buildReplayHistory(
  turns: readonly ChatTurn[],
  opts: { excludeIds: ReadonlySet<string>; isZh: boolean },
): MiMoChatMessage[] {
  const history: MiMoChatMessage[] = []
  for (const t of turns) {
    if (t.loading || opts.excludeIds.has(t.id)) continue
    if (t.role === 'user') {
      if (t.content) history.push({ role: 'user', content: (t.promptContent || t.content).slice(0, REPLAY_USER_MAX_LEN) })
      continue
    }
    if (t.toolCalls?.length && t.toolResults?.length) {
      history.push({
        role: 'assistant',
        content: replayText(t.preToolContent || ''),
        tool_calls: t.toolCalls.map((c) => ({
          id: c.id || `call_${Date.now()}`,
          type: 'function' as const,
          function: {
            name: c.name,
            arguments: typeof c.arguments === 'string' ? c.arguments : JSON.stringify(c.arguments || {}),
          },
        })),
      })
      for (const r of t.toolResults) {
        // 持久化的历史可能来自修复前的版本：脱敏/限长在发送前统一兜底；
        // 旧会话没有 status 字段时按工具名推断，保证协议链状态标记不缺失
        const status = r.status || inferToolExecStatus({ name: r.name, resultText: r.resultText })
        history.push({
          role: 'tool',
          // 旧版持久化的 toolResults 用 id 而非 toolCallId 存调用编号
          tool_call_id: (r.toolCallId || (r as { id?: string }).id) as string,
          content: formatToolResultForModel(sanitizeToolResult(r.resultText), status, opts.isZh),
        })
      }
      if (t.content) history.push({ role: 'assistant', content: replayText(t.content) })
    } else if (t.content) {
      history.push({ role: 'assistant', content: replayText(t.content) })
    }
  }
  return history
}
