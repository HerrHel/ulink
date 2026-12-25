/**
 * enrichApply.ts — 批量补齐的预览草稿、写入与撤销（写入由 draftDiff.applyDraftDiff 按需加载）
 * 标签按名字复用，缺的才建（同名只建一次）；写入前再核对一次现状，出草稿后用户自己填的内容不覆盖。
 */

import type { Bookmark } from '../../types.js'
import { ATTR_IS_GROUP } from '../../config/constants.js'
import { attrSlug } from '../../composables/domain/attrSlug.js'
import { stripTags } from '../../utils.js'
import { newId } from '../newId.js'
import { t, tN } from '../../i18n/index.js'
import { calculateDiffStats, type DraftDiffItem, type DraftDiffPayload } from './draftDiff.js'
import type { EnrichSuggestion } from './batchEnrich.js'
import type { useDataStore } from '../../stores/data.js'

/**
 * 为批量补齐备注与标签生成草稿；会替换已有备注的项默认不勾选
 */
export function createEnrichDraftDiff(suggestions: EnrichSuggestion[]): DraftDiffPayload {
  const items: DraftDiffItem[] = suggestions.map(({ bookmark: b, notes, tags }) => {
    const hasNotes = !!notes && !!stripTags(b.notes || '').trim()
    let origin = b.url
    // 会话记录会同步，条目多时只留域名省体积
    try { origin = new URL(b.url).origin } catch { /* 非标准网址原样 */ }
    return {
      id: `diff-enrich-${b.id}`,
      itemType: 'bookmark',
      changeType: 'modify',
      title: (b.title || b.url).slice(0, 60),
      url: origin,
      ...(hasNotes ? { before: { hasNotes } } : {}),
      after: { ...(notes ? { notes } : {}), ...(tags?.length ? { tags } : {}) },
      selected: !hasNotes,
    }
  })
  return {
    diffId: `diff-enrich-${Date.now()}`,
    actionName: 'apply_enrich_diff',
    title: t('ai.draftDiffEnrichTitle'),
    summary: tN('ai.draftDiffEnrichSummary', items.length),
    items,
    stats: calculateDiffStats(items),
    applied: false,
  }
}

interface Applied {
  id: string
  /** 写入的备注与原备注：撤销时备注仍是写入的那份才还原 */
  note?: { prev: string; next: string }
  addedAttrs: string[]
}

export function createEnrichApplier(ds: ReturnType<typeof useDataStore>) {
  const applied: Applied[] = []
  const created: string[] = []
  let byName: Map<string, string> | null = null

  const tagId = (name: string): string => {
    if (!byName) {
      byName = new Map()
      for (const a of ds.customAttributes) {
        if (!a.deletedAt && a.name && a.id !== ATTR_IS_GROUP) byName.set(a.name.trim().toLowerCase(), a.id)
      }
    }
    const key = name.trim().toLowerCase()
    let id = byName.get(key)
    if (!id) {
      id = attrSlug(name) || newId('attr', created.length)
      // 与已删标签或内置标签撞 id 时换一个，否则标签建了也不显示
      if (id === ATTR_IS_GROUP || ds.attributeMap[id]) id = newId('attr', created.length)
      ds.addAttribute({ id, name: name.trim(), type: 'boolean' })
      created.push(id)
      byName.set(key, id)
    }
    return id
  }

  const apply = (bm: Bookmark, after: { notes?: string; tags?: string[] }, overwrite: boolean): boolean => {
    const changes: Partial<Bookmark> = {}
    const rec: Applied = { id: bm.id, addedAttrs: [] }
    if (after.notes && (overwrite || !stripTags(bm.notes || '').trim())) {
      changes.notes = after.notes
      rec.note = { prev: bm.notes || '', next: after.notes }
    }
    if (after.tags?.length) {
      const attributes = { ...(bm.attributes || {}) }
      for (const name of after.tags) {
        const id = tagId(name)
        if (attributes[id]) continue
        attributes[id] = true
        rec.addedAttrs.push(id)
      }
      if (rec.addedAttrs.length) changes.attributes = attributes
    }
    if (!Object.keys(changes).length) return false
    ds.updateBookmark(bm.id, changes)
    applied.push(rec)
    return true
  }

  const revert = (): void => {
    for (const rec of applied) {
      const bm = ds.bookmarkMap[rec.id]
      if (!bm) continue
      const changes: Partial<Bookmark> = {}
      if (rec.note && bm.notes === rec.note.next) changes.notes = rec.note.prev
      if (rec.addedAttrs.length) {
        const attributes = { ...(bm.attributes || {}) }
        for (const id of rec.addedAttrs) delete attributes[id]
        changes.attributes = attributes
      }
      if (Object.keys(changes).length) ds.updateBookmark(rec.id, changes)
    }
    // 本次新建的标签没有别处在用就一并删掉
    for (const id of created) {
      const used = ds.bookmarks.some((b) => !b.deletedAt && b.attributes?.[id]) ||
        (ds.siblingGroups || []).some((g) => !g.deletedAt && g.attributes?.[id])
      if (!used) ds.deleteAttribute(id)
    }
  }

  return { apply, revert, count: () => applied.length }
}
