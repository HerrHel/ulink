/**
 * importPreview.ts — 把导入计划整理成预览里的清单。只读，不改任何数据。
 */
import { planImport, type ImportPlan, type LocalData } from './importPlan.js'
import { safeGetItem } from '../../lib/storageSafe.js'
import type { AppData } from '../../types.js'
import type { RestoreRef } from '../../stores/importPreview.js'

export interface PreviewRow { title: string; detail?: string }

export interface ImportPreview {
  /** 将新增（不含进回收站的） */
  add: { bookmarks: number; groups: number; categories: number; attributes: number }
  /** 备份里本来就在回收站 */
  trashed: PreviewRow[]
  /** 本机回收站里有同一条，可选择恢复 */
  restorable: Array<PreviewRow & RestoreRef>
  existing: PreviewRow[]
  /** existing 里内容和本机不同的条数 */
  differing: number
  duplicate: PreviewRow[]
  renewed: number
  /** 会被备份内容换掉的示例条目 */
  replaced: PreviewRow[]
  damaged: number
  incomplete: PreviewRow[]
  truncated: number
  /** 原分类已在本机删除，归入未分类 */
  orphaned: number
  /** 备份里是公开的笔记，导入后不公开 */
  unpublished: number
  /** 会顺带恢复的主密码设置 */
  restoresE2E: boolean
  restoresVault: boolean
  /** 不含恢复项 */
  importCount: number
  signature: string
}

const NOTES_LIMIT = 131_072
type Item = { id: string; title?: string; name?: string; url?: string; notes?: string; categoryId?: string; deletedAt?: number } & Record<string, unknown>

const row = (x: Item): PreviewRow => ({ title: x.title || x.name || x.url || x.id, detail: x.url })

/** 只比备份里有值的字段：默认导出不带账号密码和备注，空值不算不同 */
const differs = (incoming: Item, local: Item) => ['title', 'name', 'url', 'notes', 'username', 'password']
  .some(k => !!incoming[k] && JSON.stringify(incoming[k]) !== JSON.stringify(local[k]))

export function buildImportPreview(data: Partial<AppData>, local: LocalData, purged: Set<string>, damaged = 0): ImportPreview {
  return describePlan(planImport(data, local, purged), data, local, damaged)
}

/** 计划已经算好时用这个：大批量导入算一次计划要好几百毫秒 */
export function describePlan(plan: ImportPlan, data: Partial<AppData>, local: LocalData, damaged = 0): ImportPreview {
  const restorable: ImportPreview['restorable'] = []
  const existing: PreviewRow[] = []
  let differing = 0

  const kinds = [
    ['categories', plan.categories.existing, local.categories],
    ['custom_attributes', plan.attributes.existing, local.customAttributes],
    ['bookmarks', plan.bookmarks.existing, local.bookmarks],
    ['sibling_groups', plan.groups.existing, local.siblingGroups],
  ] as const
  for (const [table, items, mine] of kinds) {
    if (!items.length) continue
    const byId = new Map((mine as unknown as Item[]).map(x => [x.id, x]))
    for (const incoming of items as unknown as Item[]) {
      const own = byId.get(incoming.id)
      if (!own) continue
      if (own.deletedAt && !incoming.deletedAt) { restorable.push({ ...row(own), table, id: own.id }); continue }
      // 每份备份都带着默认分类和标签，不逐条列出
      if (table === 'categories' || table === 'custom_attributes') continue
      existing.push(row(own))
      if (differs(incoming, own)) differing++
    }
  }

  const all = [...plan.categories.add, ...plan.attributes.add, ...plan.bookmarks.add, ...plan.groups.add] as unknown as Item[]
  const live = <T extends { deletedAt?: number }>(list: T[]) => list.filter(x => !x.deletedAt).length
  const add = {
    bookmarks: live(plan.bookmarks.add), groups: live(plan.groups.add),
    categories: live(plan.categories.add), attributes: live(plan.attributes.add),
  }
  const source = [...(data.bookmarks || []), ...(data.siblingGroups || [])] as unknown as Item[]
  const gone = new Set(local.categories.filter(c => c.deletedAt).map(c => c.id))
  const addedIds = new Set(all.map(x => x.id))
  const invalid = plan.categories.invalid.length + plan.attributes.invalid.length + plan.bookmarks.invalid.length + plan.groups.invalid.length

  const view: Omit<ImportPreview, 'signature'> = {
    add,
    trashed: all.filter(x => x.deletedAt).map(row),
    restorable,
    existing,
    differing,
    duplicate: plan.bookmarks.duplicate.map(d => row(d.item as unknown as Item)),
    renewed: all.filter(x => plan.renewed.has(x.id)).length,
    replaced: plan.replaced.map(r => ({ title: r.title })),
    damaged: damaged + invalid,
    incomplete: (plan.bookmarks.incomplete as unknown as Item[]).map(row),
    truncated: source.filter(x => (x.notes?.length || 0) > NOTES_LIMIT).length,
    orphaned: source.filter(x => addedIds.has(x.id) && !x.deletedAt && gone.has(x.categoryId || '')).length,
    unpublished: (data.siblingGroups || []).filter(g => g.isPublic && !g.deletedAt && addedIds.has(g.id)).length,
    restoresE2E: !!(data as { __e2eCanary?: unknown }).__e2eCanary && !safeGetItem('lv_e2e_canary'),
    restoresVault: !!(data as { __vaultCanary?: unknown }).__vaultCanary && !safeGetItem('lv_vault_canary'),
    importCount: all.length + plan.replaced.length,
  }
  // 不含 ID：部分格式每次解析都生成新 ID
  const signature = JSON.stringify([
    view.add, view.trashed.length, view.restorable.map(r => `${r.table}:${r.id}`), view.existing.length,
    view.differing, view.replaced.length, view.duplicate.length, view.renewed, view.damaged, view.incomplete.length, view.orphaned,
  ])
  return { ...view, signature }
}
