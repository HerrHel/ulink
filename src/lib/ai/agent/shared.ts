/**
 * agent/shared.ts — 全能管家各领域执行器共用的上下文类型与实体查找（自 universalAgent.ts 拆出）
 */
import { useDataStore } from '../../../stores/data.js'
import { useUIStore } from '../../../stores/ui.js'
import { useAppStore } from '../../../stores/app.js'
import { normalizeUrlForDedup } from '../localClustering.js'
import type { Bookmark, Category } from '../../../types.js'

export interface AgentExecutionContext {
  ds?: ReturnType<typeof useDataStore>
  ui?: ReturnType<typeof useUIStore>
  app?: ReturnType<typeof useAppStore>
  signal?: AbortSignal
}

export interface AgentExecutionResult<T = unknown> {
  success: boolean
  message: string
  data?: T
}

export function _findActiveCategory(
  ds: Pick<ReturnType<typeof useDataStore>, 'categories'>,
  identifier?: string,
): Category | undefined {
  const clean = (identifier || '').trim()
  if (!clean) return undefined
  const active = ds.categories.filter((c: Category) => !c.deletedAt)
  const byId = active.find((c: Category) => c.id === clean)
  if (byId) return byId
  const lower = clean.toLowerCase()
  const byExactName = active.find((c: Category) => c.name.trim().toLowerCase() === lower)
  if (byExactName) return byExactName
  return active.find((c: Category) => c.name.toLowerCase().includes(lower))
}

export function _findActiveBookmarkByQuery(
  ds: Pick<ReturnType<typeof useDataStore>, 'bookmarks'>,
  query: string,
): Bookmark | undefined {
  const raw = String(query || '').trim()
  if (!raw) return undefined
  const active = ds.bookmarks.filter((b: Bookmark) => !b.deletedAt)
  const byId = active.find((b: Bookmark) => b.id === raw)
  if (byId) return byId
  const byUrl = active.find((b: Bookmark) => b.url === raw)
  if (byUrl) return byUrl
  const norm = normalizeUrlForDedup(raw)
  if (norm) {
    const byNorm = active.find((b: Bookmark) => normalizeUrlForDedup(b.url) === norm)
    if (byNorm) return byNorm
  }
  const lower = raw.toLowerCase()
  const byExactTitle = active.find((b: Bookmark) => b.title?.trim().toLowerCase() === lower)
  if (byExactTitle) return byExactTitle
  return active.find((b: Bookmark) => b.title?.toLowerCase().includes(lower))
}
