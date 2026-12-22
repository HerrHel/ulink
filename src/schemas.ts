import { z } from 'zod'

// 生产 CSP 禁止 eval：关掉 Zod 的动态编译，免得它每次启动都试探 new Function 并产生一条违规误报。
// 必须早于下面所有 z.object()。
z.config({ jitless: true })

export const EncryptedPasswordSchema = z.object({
  encrypted: z.literal(true),
  data: z.string(),
  iv: z.string(),
  salt: z.string(),
})

/** D2-004：数字语义字段——字符串可 coerce，非法再兜 0；严格限定为有限数字，防 Infinity 序列化为 null */
function coerceNum(fallback: number | (() => number) = 0) {
  const catchDef = typeof fallback === 'function' ? fallback : () => fallback
  return z.preprocess(
    (v) => (typeof v === 'string' && v.trim() !== '' && !Number.isNaN(Number(v)) && Number.isFinite(Number(v)) ? Number(v) : v),
    z.number().finite(),
  ).catch(catchDef)
}

/** 可选时间戳字段：容忍 null/空串/字符串数字并安全转为 undefined 或有限数字，防单条数据 null 导致整库校验失败 */
const optionalEpochSchema = z.preprocess((v) => {
  if (v == null || v === '') return undefined
  if (typeof v === 'string' && !Number.isNaN(Number(v)) && Number.isFinite(Number(v))) return Number(v)
  if (typeof v === 'number' && Number.isFinite(v)) return v
  return undefined
}, z.number().finite().optional())

/** attributes：先 strip 非 boolean 键，整表非法再 {} */
const attributesSchema = z.preprocess((v) => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return {}
  const out: Record<string, boolean> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (typeof val === 'boolean') out[k] = val
  }
  return out
}, z.record(z.string(), z.boolean())).catch({})

/**
 * 容量护栏：超长字段静默截断（bound 而非 reject）。
 * 为什么不用 .max()：保存路径（stores/app.ts saveAppData）对 safeParse 失败会整包
 * 跳过写盘——.max() 会因单条超长 notes 让**所有**数据存不进去；而 catch 侧用 '' 兜底
 * 会把存量超长内容清空。截断是唯一「不丢数据、不阻断保存」的语义，同时为云端 DB
 * 触顶防护提供行级体积上界（notes 大时 data_history 单项快照可达数百 KB）。
 * 阈值取宽松值：只截病态数据（如粘贴进 notes 的整篇文章 ×多），正常使用无感。
 */
function boundedString(max: number): (s: string) => string {
  return (s) => (s.length > max ? s.slice(0, max) : s)
}
const boundTitle = boundedString(500)
const boundUrl = boundedString(4096)
const boundNotes = boundedString(131_072)
const boundName = boundedString(200)
const boundIcon = boundedString(8_192)

export const BookmarkSchema = z.object({
  id: z.string(),
  // title 与其它可降级字段同口径：类型异常（null/数字）不能拖垮整条 BookmarkSchema，
  // 否则 AppDataSchema 整体失败会让加载侧回退示例数据、用户整库丢失。
  // url 仍保持严格校验：缺 url 的记录本身不可用，保留「坏数据 → 回退 localStorage」的安全网。
  title: z.string().transform(boundTitle).catch(''),
  url: z.string().transform(boundUrl),
  username: z.string().catch(''),
  password: z.union([z.string(), EncryptedPasswordSchema]).catch(''),
  notes: z.string().catch('').transform(boundNotes),
  icon: z.string().catch('').transform(boundIcon),
  iconDark: z.string().catch('').transform(boundIcon).optional(),
  categoryId: z.string().catch('uncategorized'),
  parentId: z.string().nullable().catch(null),
  // C2/D2-004：可降级语义字段；类型可修复时优先 coerce，避免整字段清空。
  order: coerceNum(0),
  useCount: coerceNum(0),
  attributes: attributesSchema,
  isExpanded: z.boolean().catch(false),
  createdAt: coerceNum(() => Date.now()),
  updatedAt: coerceNum(() => Date.now()),
  deletedAt: optionalEpochSchema,
  pinnedAt: optionalEpochSchema,
})

export const SiblingGroupSchema = z.object({
  id: z.string(),
  name: z.string().transform(boundName).catch(''),
  categoryId: z.string().catch('uncategorized'),
  icon: z.string().catch('').transform(boundIcon),
  order: coerceNum(0),
  isExpanded: z.boolean().catch(false),
  attributes: attributesSchema,
  bookmarkIds: z.array(z.string()).catch([]),
  notes: z.string().catch('').transform(boundNotes),
  updatedAt: coerceNum(() => Date.now()),
  useCount: coerceNum(0),
  isPublic: z.boolean().optional(),
  deletedAt: optionalEpochSchema,
  pinnedAt: optionalEpochSchema,
})

// D2-003：icon/color 必须 .catch，单条坏分类不能拖垮 AppData → DEFAULTS
export const CategorySchema = z.object({
  id: z.string(),
  name: z.string().transform(boundName).catch(''),
  icon: z.string().catch('').transform(boundIcon),
  color: z.string().catch(''),
  order: coerceNum(0),
  updatedAt: optionalEpochSchema,
  deletedAt: optionalEpochSchema,
})

export const CustomAttributeSchema = z.object({
  id: z.string(),
  name: z.string().transform(boundName).catch(''),
  type: z.literal('boolean'),
  updatedAt: optionalEpochSchema,
  deletedAt: optionalEpochSchema,
})

export const AppDataSchema = z.object({
  bookmarks: z.array(BookmarkSchema),
  siblingGroups: z.array(SiblingGroupSchema),
  categories: z.array(CategorySchema),
  customAttributes: z.array(CustomAttributeSchema),
  _masterCanary: z.union([z.string(), EncryptedPasswordSchema]).catch('').optional(),
  /** @deprecated 兼容旧盘；迁移门控请用 _schemaVersion，写入序号用 _writeSeq */
  _dataVersion: optionalEpochSchema,
  _schemaVersion: optionalEpochSchema,
  _writeSeq: optionalEpochSchema,
  _savedAt: optionalEpochSchema,
})
