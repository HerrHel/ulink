/**
 * itemFingerprint.ts — 条目里用户会改的那些字段的指纹；空值的几种写法视为相同。
 * 导入撤销用它判断「改过没有」，示例替换用它判断「是不是没动过的示例」。
 */
const FIELDS = ['title', 'name', 'url', 'username', 'password', 'notes', 'categoryId', 'parentId', 'attributes', 'bookmarkIds', 'color', 'isPublic', 'pinnedAt']

export function itemFingerprint(item: object): number {
  const norm = (v: unknown): unknown => {
    if (!v || (Array.isArray(v) && !v.length)) return ''
    if (typeof v !== 'object' || Array.isArray(v)) return v
    const entries = Object.entries(v as object).filter(([, x]) => x).sort(([a], [b]) => a.localeCompare(b))
    return entries.length ? entries : ''
  }
  const text = JSON.stringify(FIELDS.map(k => norm((item as Record<string, unknown>)[k])))
  let h = 2166136261
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619)
  return h >>> 0
}
