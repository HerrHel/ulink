import { bookmarkDefaults } from '../bookmarkDefaults.js'
import { candidateTags } from './candidateTags.js'
import { CAT_UNCATEGORIZED } from '../../config/constants.js'
import { newId } from '../newId.js'
import { fixUrl, safeIconUrl } from '../../utils.js'
import type { Bookmark } from '../../types.js'
import type { AiCandidateBookmark } from '../../types/ai.js'
import type { useDataStore } from '../../stores/data.js'

type DataStore = ReturnType<typeof useDataStore>

/** 候选网站 → 完整 Bookmark（不入库，调用方自行 ds.addBookmark + saveAppData） */
export function candidateToBookmark(
  ds: DataStore,
  c: AiCandidateBookmark,
  icon = '',
  order = nextOrder(ds),
): Bookmark {
  const attributes: Record<string, boolean> = {}
  if (c.suggestedAttrIds?.length) {
    const validAttrIds = new Set(
      ds?.customAttributes?.filter(a => !a.deletedAt && a.id !== 'is-group').map(a => a.id) ?? []
    )
    for (const aid of c.suggestedAttrIds) {
      if (aid === 'is-group') continue
      if (validAttrIds.has(aid)) {
        attributes[aid] = true
      }
    }
  }
  let categoryId = c.categoryId
  if (categoryId && categoryId !== CAT_UNCATEGORIZED) {
    const cat = ds?.categoryMap?.[categoryId]
    if (!cat || cat.deletedAt) {
      categoryId = CAT_UNCATEGORIZED
    }
  } else {
    categoryId = CAT_UNCATEGORIZED
  }
  return {
    ...bookmarkDefaults(order),
    title: c.title,
    // 被拒的网址（javascript: 等）不能原样退回
    url: fixUrl(c.url),
    username: '',
    password: '',
    notes: c.notes?.trim() || (c.highlight?.trim() !== c.title.trim() ? c.highlight?.trim() : '') || '',
    icon: safeIconUrl(icon) || safeIconUrl(c.icon),
    iconDark: safeIconUrl(c.iconDark),
    categoryId,
    parentId: null,
    attributes,
  }
}

function nextOrder(ds: DataStore): number {
  return ds?.nextBookmarkOrder?.() ?? (ds?.bookmarks?.reduce((m, b) => Math.max(m, b.order || 0), 0) ?? 0) + 1
}

/** 先规划书签和标签，书签被拒绝时不得创建孤立标签。 */
export function saveCandidates(ds: DataStore, cards: AiCandidateBookmark[]): Bookmark[] {
  // 网址不合法的整条不存，免得留下一条打不开的书签
  cards = cards.filter((c) => fixUrl(c.url))
  if (!cards.length) return []
  const base = nextOrder(ds)
  const pending = new Map<string, { id: string; name: string; type: 'boolean' }>()
  const rows = cards.map((c, index) => {
    const bm = candidateToBookmark(ds, c, '', base + index)
    for (const name of candidateTags(c.tags)) {
      const key = name.toLowerCase()
      const matches = ds.customAttributes.filter(a => a.name.trim().toLowerCase() === key)
      const existing = matches.find(a => !a.deletedAt && a.id !== 'is-group')
      if (matches.length && !existing) continue
      if (!existing && !pending.has(key)) pending.set(key, { id: newId('attr'), name, type: 'boolean' })
      const attr = existing ?? pending.get(key)
      if (attr) bm.attributes[attr.id] = true
    }
    return bm
  })
  if (rows.length === 1 ? ds.addBookmark(rows[0]) === false : !ds.appendBookmarks(rows)) return []
  for (const attr of pending.values()) ds.addAttribute(attr)
  return rows
}

export function saveCandidate(ds: DataStore, c: AiCandidateBookmark): Bookmark | undefined {
  return saveCandidates(ds, [c])[0]
}
