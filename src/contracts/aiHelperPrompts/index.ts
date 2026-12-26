/**
 * AI 辅助任务（查询改写 / 批量补齐 / 整理未分类）的系统提示词——客户端与 mimo-chat 共用。
 *
 * 一次提问只扣一次 AI 次数，但会带出好几个辅助请求。mimo-chat 用这里的原文逐字核对，确认是辅助任务
 * 才让它搭同一次扣费（见 cloudbase/_shared/turn-billing.ts）；对不上的一律按新提问扣次。
 * ⚠️ 改提示词必须重新部署 mimo-chat，且先部署函数再发站点。还在用旧页面的用户，旧提示词会对不上、
 * 每批各扣一次：措辞有实质改动时，把旧版原文加进 LEGACY_HELPER_PROMPTS 保留一段时间。
 *
 * 每个任务一个文件、前端各自直接引用：合在一个文件里会让打包器重排首屏分包（实测首屏多 7KB、12 个请求）。
 * 本文件只给服务端和测试用。
 */
import { RULES_HEAD_EN, RULES_HEAD_ZH, enrichBase, enrichPrompt } from './enrich'
import { inboxPrompt } from './inbox'
import { queryExpandPrompt } from './queryExpand'

export { enrichPrompt, inboxPrompt, queryExpandPrompt }

/** 附在补齐提示词后面的个人偏好最多这么长，超出按新提问计次 */
const MAX_RULES_CHARS = 2000

/** 已改版但仍可能被旧页面使用的系统提示词原文 */
const LEGACY_HELPER_PROMPTS: string[] = []

/** 是不是三种辅助任务之一的系统提示词（补齐任务允许附带个人偏好） */
export function isHelperPrompt(system: string): boolean {
  if (LEGACY_HELPER_PROMPTS.includes(system)) return true
  for (const zh of [true, false]) {
    if (system === queryExpandPrompt(zh) || system === inboxPrompt(zh)) return true
    for (const opts of [{ notes: true, tags: true }, { notes: true, tags: false }, { notes: false, tags: true }]) {
      const base = enrichBase(opts, zh)
      if (system === base) return true
      if (system.startsWith(base + (zh ? RULES_HEAD_ZH : RULES_HEAD_EN)) && system.length <= base.length + MAX_RULES_CHARS) return true
    }
  }
  return false
}
