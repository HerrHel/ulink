/**
 * importSeed.ts — 本机没改过的示例条目，备份里改过的话用备份内容替换。
 * 只看书签和笔记；备份里空着的字段（默认导出不带账号密码和备注）不覆盖示例原值。
 */
import { buildSeedDefaults } from '../../config/constants.js'
import { itemFingerprint } from '../../lib/itemFingerprint.js'
import { remapNoteRefs } from '../../lib/noteRefs.js'
import type { Bookmark, SiblingGroup } from '../../types.js'

export interface Replacement {
  table: 'bookmarks' | 'sibling_groups'
  id: string
  title: string
  patch: Record<string, unknown>
  /** 被换掉的原值，撤销时写回 */
  prev: Record<string, unknown>
}

const PATCH_FIELDS = {
  bookmarks: ['title', 'url', 'username', 'password', 'notes', 'icon', 'categoryId', 'attributes', 'pinnedAt'],
  sibling_groups: ['name', 'notes', 'bookmarkIds', 'categoryId', 'icon', 'attributes', 'pinnedAt'],
} as const

type Item = { id: string; deletedAt?: number; title?: string; name?: string } & Record<string, unknown>

let variants: Map<string, Item[]> | null = null
/** 两种界面语言下的示例内容 */
export function seedVariants(): Map<string, Item[]> {
  if (variants) return variants
  variants = new Map()
  for (const locale of ['zh-CN', 'en-US'] as const) {
    const seed = buildSeedDefaults(locale)
    for (const item of [...seed.bookmarks, ...seed.siblingGroups] as unknown as Item[]) {
      variants.set(item.id, [...(variants.get(item.id) || []), item])
    }
  }
  return variants
}

const filled = (v: unknown) => Array.isArray(v) ? v.length > 0
  : v && typeof v === 'object' ? Object.keys(v).length > 0
  : !!v

export function planSeedReplacements(
  local: { bookmarks: Bookmark[]; siblingGroups: SiblingGroup[] },
  incoming: { bookmarks: Bookmark[]; siblingGroups: SiblingGroup[] },
  ctx: { categoryIds: Set<string>; liveBookmarks: Set<string>; idMap: Map<string, string> },
): Replacement[] {
  const out: Replacement[] = []
  const seeds = seedVariants()
  const tables = [
    ['bookmarks', local.bookmarks, incoming.bookmarks],
    ['sibling_groups', local.siblingGroups, incoming.siblingGroups],
  ] as const
  for (const [table, mine, theirs] of tables) {
    const own = new Map((mine as unknown as Item[]).map(x => [x.id, x]))
    for (const item of theirs as unknown as Item[]) {
      const current = own.get(item.id)
      const known = seeds.get(item.id)
      if (!current || !known || current.deletedAt || item.deletedAt) continue
      if (!known.some(v => itemFingerprint(v) === itemFingerprint(current))) continue

      const patch: Record<string, unknown> = {}
      for (const field of PATCH_FIELDS[table]) {
        let value = item[field]
        if (field === 'bookmarkIds' && Array.isArray(value)) {
          value = [...new Set(value.map(id => ctx.idMap.get(id) || id))].filter(id => ctx.liveBookmarks.has(id))
        }
        if (field === 'notes' && table === 'sibling_groups' && typeof value === 'string') value = remapNoteRefs(value, ctx.idMap)
        if (field === 'categoryId' && !ctx.categoryIds.has(value as string)) continue
        if (filled(value) && JSON.stringify(value) !== JSON.stringify(current[field])) patch[field] = value
      }
      const changes = (base: Item) => itemFingerprint({ ...base, ...patch }) !== itemFingerprint(base)
      // 备份里只是另一种语言的示例原文，不算改过
      if (!changes(current) || known.some(v => !changes(v))) continue
      out.push({
        table, id: item.id, title: String(patch.title || patch.name || current.title || current.name),
        patch, prev: Object.fromEntries(Object.keys(patch).map(k => [k, current[k]])),
      })
    }
  }
  return out
}
