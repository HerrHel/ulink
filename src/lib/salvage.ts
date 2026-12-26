/**
 * salvage.ts — 整份数据里有坏记录时，只去掉 / 修补坏的那几条，其余照常使用。
 * 纯函数：加载本地数据与导入备份共用。
 */
import { BookmarkSchema, SiblingGroupSchema, CategorySchema, CustomAttributeSchema } from '../schemas.js'

const LISTS = {
  bookmarks: BookmarkSchema,
  siblingGroups: SiblingGroupSchema,
  categories: CategorySchema,
  customAttributes: CustomAttributeSchema,
} as const

export interface SalvageResult {
  data: Record<string, unknown>
  /** 去掉的记录数 */
  dropped: number
  /** 把坏字段清空后保留下来的记录数 */
  repaired: number
}

/**
 * repair：本机数据传 true——有 id 的记录尽量留下（坏字段清空，updatedAt 压到 1，让云端版本胜出）；
 * 导入文件传 false——坏记录直接跳过。
 */
export function salvageAppData(raw: object, { repair }: { repair: boolean }): SalvageResult {
  const data: Record<string, unknown> = { ...(raw as Record<string, unknown>) }
  let dropped = 0, repaired = 0
  for (const [key, schema] of Object.entries(LISTS)) {
    const list = data[key]
    const kept: unknown[] = []
    for (const item of Array.isArray(list) ? list : []) {
      const first = schema.safeParse(item)
      if (first.success) { kept.push(item); continue }
      const id = (item as { id?: unknown } | null)?.id
      if (repair && typeof id === 'string' && id) {
        const patched: Record<string, unknown> = { ...(item as Record<string, unknown>), updatedAt: 1 }
        for (const issue of first.error.issues) {
          const field = String(issue.path[0])
          patched[field] = field === 'type' ? 'boolean' : ''
        }
        if (schema.safeParse(patched).success) { kept.push(patched); repaired++; continue }
      }
      dropped++
    }
    data[key] = kept
  }
  return { data, dropped, repaired }
}
