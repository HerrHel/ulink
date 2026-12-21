import type { Category, CustomAttribute } from '../../types.js'
import type { AiCandidateBookmark } from '../../types/ai.js'
import { t } from '../../i18n/index.js'
import { getSmartPrefill } from './smartPrefill.js'
import { candidateTags } from './candidateTags.js'

/** 流式内嵌卡片和整轮候选使用相同的备注、标签与分类。 */
export function parseCandidateDetails(
  item: Record<string, unknown>, url: string, categories: Category[], attributes: CustomAttribute[]
): AiCandidateBookmark {
  const title = String(item.title).trim()
  const prefill = getSmartPrefill(url, [], categories, attributes)
  const matched = categories.find(c => !c.deletedAt && c.name === item.suggestedCategory &&
    c.id !== 'all' && c.id !== 'uncategorized')
  const tags = candidateTags(item.tags)
  const notes = [item.notes, item.description, item.highlight]
    .map(v => typeof v === 'string' ? v.trim() : '')
    .find(v => v && v !== title) || (prefill.confidence === 'fallback' ? '' : prefill.notes || '')
  return {
    title, url, notes,
    categoryId: matched?.id || prefill.categoryId || undefined,
    suggestedAttrIds: prefill.suggestedAttrIds?.length ? prefill.suggestedAttrIds : undefined,
    tags: tags.length ? tags : undefined,
    tag: tags[0] || (notes.includes('开源') ? t('ai.tagOpenFree') : t('ai.tagSmartRec')),
    highlight: notes || title,
  }
}
