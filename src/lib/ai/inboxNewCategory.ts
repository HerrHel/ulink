/**
 * inboxNewCategory.ts — 收件箱清零「建议新建分类」的哨兵编码与落盘
 *
 * 规划阶段不建分类：模型建议的新分类用哨兵 id `newcat:<名称>` 贯穿 预案 → 草稿卡片 → 应用，
 * 用户确认应用时才按名称落成真实分类——同名在用分类直接复用、同名软删分类恢复、都没有才新建；
 * 撤销时把本次新建 / 恢复、且已经没有存活书签与笔记组的分类删回去。
 *
 * 背景（2026-12-10 实测）：账号只剩「免费工具合集」等少数宽泛分类时，旧实现只许在现有分类里挑，
 * 27 条演示书签里 21 条被塞进「免费工具合集」（含 QQ 邮箱、B 站、力扣）。
 */

import { createCategory } from '../../utils.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import type { Category } from '../../types.js'

export const NEW_CAT_PREFIX = 'newcat:'
/** 单次整理最多建议的新分类数、新分类至少要装下的书签条数（提示词里也写着，真源在 contracts） */
export { MAX_NEW_CATEGORIES, MIN_NEW_CATEGORY_ITEMS } from '../../contracts/aiHelperPrompts/inboxLimits.js'
const MAX_NAME_LEN = 12
const RESERVED = ['all', '全部', 'uncategorized', '未分类']

export function isNewCategoryId(id?: string | null): id is string {
  return !!id && id.startsWith(NEW_CAT_PREFIX)
}

export function toNewCategoryId(name: string): string {
  return NEW_CAT_PREFIX + name
}

export function newCategoryNameOf(id: string): string {
  return id.slice(NEW_CAT_PREFIX.length)
}

/** 清洗模型建议的新分类名：去括号引号、压空白、去首尾标点、截断；保留名或清洗后为空返回 '' */
export function sanitizeNewCategoryName(raw: string): string {
  const s = (raw || '')
    .replace(/[「」『』"'“”‘’《》[\]【】()（）]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[\s,，。.、:：;；!！?？\-—]+|[\s,，。.、:：;；!！?？\-—]+$/g, '')
    .slice(0, MAX_NAME_LEN)
    .trim()
  if (!s || RESERVED.includes(s.toLowerCase())) return ''
  return s
}

/** 应用阶段需要的数据层能力（数据 store 的子集，便于单测注入） */
export interface NewCategoryStore {
  categories: Category[]
  bookmarks: Array<{ categoryId?: string; deletedAt?: number | null }>
  siblingGroups?: Array<{ categoryId?: string; deletedAt?: number | null }>
  addCategory(cat: Category): void
  restoreCategory(id: string): void
  deleteCategory(id: string): void
}

/**
 * 一次「应用」内共用的解析器：resolve 把哨兵 id 落成真实分类 id（同名只建一次），
 * 其余 id 原样返回；revert 供撤销调用。
 */
export function createNewCategoryResolver(ds: NewCategoryStore) {
  const cache = new Map<string, string>()
  const touched: string[] = []

  const resolve = (catId?: string): string | undefined => {
    if (!isNewCategoryId(catId)) return catId
    const name = sanitizeNewCategoryName(newCategoryNameOf(catId))
    if (!name) return undefined
    const key = name.toLowerCase()
    const hit = cache.get(key)
    if (hit) return hit
    const sameName = (c: Category) => c.name.trim().toLowerCase() === key
    const active = ds.categories.find(
      (c) => !c.deletedAt && c.id !== CAT_ALL && c.id !== CAT_UNCATEGORIZED && sameName(c),
    )
    let id: string
    if (active) {
      id = active.id
    } else {
      const softDeleted = ds.categories.find((c) => c.deletedAt && sameName(c))
      if (softDeleted) {
        ds.restoreCategory(softDeleted.id)
        id = softDeleted.id
      } else {
        const cat = createCategory(name)
        // 序号语义：新分类排最后（同 addNewCategory）
        cat.order = ds.categories.filter((c) => !c.deletedAt).length
        ds.addCategory(cat)
        id = cat.id
      }
      touched.push(id)
    }
    cache.set(key, id)
    return id
  }

  /** 撤销：本次新建 / 恢复、且已经空了的分类删回去（用户之后往里放了东西的保留） */
  const revert = () => {
    for (const id of touched) {
      const used =
        ds.bookmarks.some((b) => !b.deletedAt && b.categoryId === id) ||
        (ds.siblingGroups || []).some((g) => !g.deletedAt && g.categoryId === id)
      if (!used) ds.deleteCategory(id)
    }
  }

  return { resolve, revert, touched }
}
