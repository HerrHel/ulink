/**
 * fieldBase — 逐字段判断「云端这一项有没有被他端改过」
 *
 * 只比整条的修改时间，分不清「他端改了标题、本机改了备注」（应各取所需）和「两端都改了标题」
 * （应问用户）；设备时钟不准时还会判反。因此本机首次改动某个字段时，记下改动前（＝与云端一致）
 * 那个值的指纹，合并时与云端现值对照。只存指纹不存原文，随待同步标记一起落盘、随 op 进队列。
 */
import { noteText } from './groupCards.js'

/** 某一项改过的字段；base = 各字段改动前的指纹。挂在集合上，清除标记时一并消失 */
export type TrackedFields = Set<string> & { base?: Record<string, string> }

/** 规整为可比较的字符串：本机与云端对「空」、密码、属性键顺序的写法不同，不能算改动 */
export function fieldKey(field: string, v: unknown): string {
  if (!v || (field === 'categoryId' && v === 'uncategorized')) return ''
  if (field === 'notes') return noteText(String(v))
  if (typeof v !== 'object') return String(v)
  if (Array.isArray(v)) return v.length ? JSON.stringify(v) : ''
  const o = v as Record<string, unknown>
  if (o.encrypted) return `${o.salt}.${o.iv}.${o.data}`
  const on = Object.keys(o).filter(k => o[k]).sort()
  return on.length ? JSON.stringify(on.map(k => [k, o[k]])) : ''
}

export const sameField = (field: string, a: unknown, b: unknown): boolean =>
  a === b || fieldKey(field, a) === fieldKey(field, b)

/** 内容是否原样一致：笔记连卡片一起比（移出书签只动卡片，也要推上云） */
export const sameValue = (field: string, a: unknown, b: unknown): boolean =>
  field === 'notes' ? (a || '') === (b || '') : sameField(field, a, b)

/** 53 位指纹（cyrb53），只用于判断是否变过 */
export function fieldHash(field: string, v: unknown): string {
  const s = fieldKey(field, v)
  let a = 0xdeadbeef, b = 0x41c6ce57
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    a = Math.imul(a ^ c, 2654435761)
    b = Math.imul(b ^ c, 1597334677)
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909)
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909)
  return (4294967296 * (2097151 & b) + (a >>> 0)).toString(36)
}
