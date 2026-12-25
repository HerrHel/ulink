/**
 * diffFollowUp.ts — 草稿应用完之后的下一步：整理完接着补齐备注和标签，补齐完给一个能马上试的搜索
 * 只算文案与按钮，不发请求、不改数据；由 useAiActionCards 在应用成功后按需加载。
 */

import { ATTR_IS_GROUP } from '../../config/constants.js'
import { displayText } from '../../utils.js'
import { t, tN } from '../../i18n/index.js'
import { countEnrichPending } from './batchEnrich.js'
import { isAiEnabled } from './aiEnabled.js'
import { searchReply } from './suggestedReplies.js'
import type { DraftDiffPayload } from './draftDiff.js'
import type { useDataStore } from '../../stores/data.js'

export interface DiffFollowUp {
  lines: string[]
  replies: string[]
}

/** 这次补上的标签里，带它的书签最多的一个（至少 2 个才值得搜） */
function pickSearchTag(payload: DraftDiffPayload, ds: ReturnType<typeof useDataStore>): { name: string; n: number } | null {
  const applied = new Set(payload.items.filter((i) => i.selected).flatMap((i) => i.after?.tags || []).map((x) => x.trim().toLowerCase()))
  if (!applied.size) return null
  let best: { name: string; n: number } | null = null
  for (const a of ds.customAttributes) {
    const name = displayText(a.name).trim()
    if (a.deletedAt || a.id === ATTR_IS_GROUP || !applied.has(name.toLowerCase())) continue
    // 子书签收在父书签下、不单独列出，不计入，免得和搜索结果对不上
    const n = ds.bookmarks.filter((b) => !b.deletedAt && !b.parentId && b.attributes?.[a.id]).length
    if (n >= 2 && n > (best?.n ?? 0)) best = { name, n }
  }
  return best
}

export function buildDiffFollowUp(payload: DraftDiffPayload, ds: ReturnType<typeof useDataStore>): DiffFollowUp {
  // 没轮到的先接着做完（文案沿用出草稿时的范围）
  const replies = [...(payload.nextReplies || [])]
  const lines: string[] = []
  if (payload.actionName === 'apply_inbox_zero_diff') {
    const n = isAiEnabled() ? countEnrichPending(ds, { notes: true, tags: true }) : 0
    if (n > 0) {
      lines.push(tN('aiCmd.followEnrich', n))
      replies.push(t('aiCmd.followEnrichReply'))
    }
  } else if (payload.actionName === 'apply_enrich_diff') {
    const tag = pickSearchTag(payload, ds)
    if (tag) {
      lines.push(tN('aiCmd.followSearch', tag.n, { tag: tag.name }))
      replies.push(searchReply(tag.name))
    }
  }
  return { lines, replies }
}
