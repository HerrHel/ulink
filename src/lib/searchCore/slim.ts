/**
 * searchCore/slim.ts — 主线程侧：Store 数据 → Slim 文档 + 指纹差量
 *
 * 每次 _searchVersion 变化只需比对「指纹」找出真正变了的文档，补丁里只带这些，
 * 万级数据一次比对是个位数毫秒。组笔记 HTML → 纯文本交给 RagCore（Worker 侧）做。
 * 本模块在主线程运行（需要 isThreePartCipher 过滤锁定态密文），不进 Worker；
 * 它在首屏 data 分包里，**不要引入 searchCore/text.ts**（会多拆出一个首屏共享分包）。
 */
import type { Bookmark, SiblingGroup, Category, CustomAttribute } from '../../types.js'
import { isThreePartCipher } from '../../crypto.js'
import type { DataPatch, SlimBookmark, SlimGroup } from './types.js'

function _plain(v: string | undefined | null): string {
  if (!v) return ''
  return isThreePartCipher(v) ? '' : v
}

function attrNamesOf(attributes: Record<string, boolean> | undefined, attrNames: Map<string, string>): string[] {
  if (!attributes) return []
  const out: string[] = []
  for (const k of Object.keys(attributes)) {
    if (!attributes[k]) continue
    const n = _plain(attrNames.get(k) || '')
    if (n) out.push(n)
  }
  return out
}

export interface SlimContext {
  attrNames: Map<string, string>
  catNames: Map<string, string>
}

export function buildSlimContext(customAttributes: CustomAttribute[], categories: Category[] = []): SlimContext {
  const attrNames = new Map<string, string>()
  for (const a of customAttributes) if (a && !a.deletedAt) attrNames.set(a.id, a.name)
  const catNames = new Map<string, string>()
  for (const c of categories) if (c && !c.deletedAt) catNames.set(c.id, _plain(c.name))
  return { attrNames, catNames }
}

export function slimBookmark(b: Bookmark, ctx: SlimContext): SlimBookmark {
  const parentId = (b as { parentId?: string | null }).parentId
  return {
    id: b.id,
    title: _plain(b.title),
    url: _plain(b.url),
    notes: _plain(b.notes),
    username: _plain(b.username),
    attrNames: attrNamesOf(b.attributes, ctx.attrNames),
    categoryId: b.categoryId || '',
    categoryName: (b.categoryId && ctx.catNames.get(b.categoryId)) || '',
    parentId: parentId || '',
    useCount: b.useCount || 0,
  }
}

export function slimGroup(g: SiblingGroup, ctx: SlimContext, liveBookmark: (id: string) => boolean): SlimGroup {
  return {
    id: g.id,
    name: _plain(g.name),
    notes: _plain(g.notes),
    attrNames: attrNamesOf(g.attributes, ctx.attrNames),
    categoryId: g.categoryId || '',
    categoryName: (g.categoryId && ctx.catNames.get(g.categoryId)) || '',
    bookmarkIds: (g.bookmarkIds || []).filter(liveBookmark),
    useCount: g.useCount || 0,
  }
}

/**
 * 指纹：覆盖所有会进入 Slim 文档的源字段（解密后标题变化但 updatedAt 不变也能识别）。
 * 存成定长元组逐项 === 比较，而不是每次拼一条长字符串：未变化的字段是同一字符串引用，
 * 比较是指针级的；万级数据一次全量比对从 ~27ms（拼串 + GC）降到个位数毫秒。
 */
type Print = unknown[]

function samePrint(a: Print | undefined, b: Print): boolean {
  if (!a || a.length !== b.length) return false
  for (let i = 0; i < b.length; i++) if (a[i] !== b[i]) return false
  return true
}

function bmPrint(b: Bookmark, ctx: SlimContext): Print {
  return [
    b.updatedAt || 0, b.title || '', b.url || '', b.notes || '', b.username || '',
    attrKey(b.attributes, ctx), b.categoryId || '', (b.categoryId && ctx.catNames.get(b.categoryId)) || '',
    (b as { parentId?: string | null }).parentId || '', b.useCount || 0,
  ]
}

function grpPrint(g: SiblingGroup, ctx: SlimContext, memberKey: string): Print {
  return [
    g.updatedAt || 0, g.name || '', g.notes || '', attrKey(g.attributes, ctx), g.categoryId || '',
    (g.categoryId && ctx.catNames.get(g.categoryId)) || '', memberKey, g.useCount || 0,
  ]
}

function attrKey(attributes: Record<string, boolean> | undefined, ctx: SlimContext): string {
  if (!attributes) return ''
  let s = ''
  for (const k in attributes) if (attributes[k]) s += `${ctx.attrNames.get(k) || k},`
  return s
}

/**
 * 差量追踪器：记住上次发出去的每个文档指纹，算出本次补丁。
 * 软删除视同删除；isFullResync=true（首次或 reset 后）补丁带 reset 标记。
 */
export class SlimDiffer {
  private bmPrints = new Map<string, Print>()
  private grpPrints = new Map<string, Print>()
  private primed = false

  reset(): void {
    this.bmPrints.clear()
    this.grpPrints.clear()
    this.primed = false
  }

  diffBookmarks(bookmarks: Bookmark[], ctx: SlimContext, patch: DataPatch): void {
    const seen = new Set<string>()
    const ups: SlimBookmark[] = []
    for (const b of bookmarks) {
      if (!b || b.deletedAt) continue
      seen.add(b.id)
      const p = bmPrint(b, ctx)
      if (samePrint(this.bmPrints.get(b.id), p)) continue
      this.bmPrints.set(b.id, p)
      ups.push(slimBookmark(b, ctx))
    }
    const removed: string[] = []
    for (const id of this.bmPrints.keys()) if (!seen.has(id)) removed.push(id)
    for (const id of removed) this.bmPrints.delete(id)
    if (ups.length) patch.bookmarks = ups
    if (removed.length) patch.removedBookmarks = removed
    this.markPrimed(patch)
  }

  diffGroups(groups: SiblingGroup[], ctx: SlimContext, liveBookmark: (id: string) => boolean, patch: DataPatch): void {
    const seen = new Set<string>()
    const ups: SlimGroup[] = []
    for (const g of groups) {
      if (!g || g.deletedAt) continue
      seen.add(g.id)
      const ids = (g.bookmarkIds || []).filter(liveBookmark)
      const p = grpPrint(g, ctx, ids.join(','))
      if (samePrint(this.grpPrints.get(g.id), p)) continue
      this.grpPrints.set(g.id, p)
      ups.push(slimGroup(g, ctx, liveBookmark))
    }
    const removed: string[] = []
    for (const id of this.grpPrints.keys()) if (!seen.has(id)) removed.push(id)
    for (const id of removed) this.grpPrints.delete(id)
    if (ups.length) patch.groups = ups
    if (removed.length) patch.removedGroups = removed
    this.markPrimed(patch)
  }

  private markPrimed(patch: DataPatch): void {
    if (!this.primed) { patch.reset = true; this.primed = true }
  }
}

export function isEmptyPatch(p: DataPatch): boolean {
  return !p.reset && !p.bookmarks?.length && !p.groups?.length && !p.removedBookmarks?.length && !p.removedGroups?.length
}
