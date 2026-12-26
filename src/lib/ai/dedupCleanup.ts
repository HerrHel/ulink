/**
 * dedupCleanup — 重复书签清理面板的数据与操作（设置 → 数据）
 * 查找与合并规则都在 localClustering / mergeBookmarks，这里只管「列出来、按勾选执行、能撤回」。
 */
import { shallowRef } from 'vue'
import type { Bookmark } from '../../types.js'
import type { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { findDuplicateCandidates } from './localClustering.js'
import { createBookmarkMerger, type RevertResult } from './mergeBookmarks.js'

type Store = ReturnType<typeof useDataStore>

export interface DedupGroup {
  key: string
  items: Bookmark[]
  /** 默认保留的那条 */
  suggested: string
}

/** keepUrl：用户亲自改选了保留项，网址按那条的来 */
export interface MergeChoice { keep: Bookmark; remove: Bookmark[]; keepUrl: boolean }

export function listDuplicateGroups(bookmarks: Bookmark[]): DedupGroup[] {
  return findDuplicateCandidates(bookmarks).map(({ primary, duplicates }) => {
    const items = [primary, ...duplicates]
    // 与谁是主书签无关：换一条保留、合并掉其中几条后，其余的勾选状态不乱
    return { key: items.map(b => b.id).sort().join('|'), items, suggested: primary.id }
  })
}

/** 最近一次清理，面板关掉再开也能撤回；刷新页面后失效（仍可从回收站恢复） */
export const lastCleanup = shallowRef<{ count: number; space: string; revert: () => Promise<RevertResult | null> } | null>(null)

export function runCleanup(ds: Store, choices: MergeChoice[]): { merged: number; skipped: number } {
  const merger = createBookmarkMerger(ds)
  let merged = 0, skipped = 0
  for (const { keep, remove, keepUrl } of choices) {
    for (const dup of remove) if (merger.merge(keep, dup, keepUrl)) merged++; else skipped++
  }
  if (merged) lastCleanup.value = { count: merged, space: useUIStore().curSpace, revert: merger.revert }
  return { merged, skipped }
}

/** 撤回指定的那次清理（默认最近一次）；已撤回过、或已切到别的空间时返回 undefined，暂时撤不了返回 null */
export async function undoCleanup(run = lastCleanup.value): Promise<RevertResult | null | undefined> {
  if (!run || run !== lastCleanup.value || run.space !== useUIStore().curSpace) return undefined
  lastCleanup.value = null
  const done = await run.revert()
  if (!done && !lastCleanup.value) lastCleanup.value = run
  return done
}
