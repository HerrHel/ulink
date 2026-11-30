/**
 * legacyFields — 旧数据形态（snake_case 远端行直接落进本地）的兼容读取
 *
 * 历史上部分导入 / 早期同步路径会把 `parent_id`、`bookmark_ids` 原样写进本地对象，
 * migrations.ts 加载时会归一化，但内存里仍可能短暂存在旧形态（例如分享页注水、
 * 未经迁移的导入批次）。各调用点过去各写一份 `(x as any).parent_id`；统一收口到这里，
 * 读取口径一致，且不再用 any 抹类型。
 */

interface WithLegacyParent {
  parentId?: string | null
}

interface WithLegacyBookmarkIds {
  bookmarkIds?: string[] | null
}

/** 父书签 id：优先新字段，兼容旧 parent_id */
export function readParentId(b: WithLegacyParent): string | null | undefined {
  return b.parentId || (b as WithLegacyParent & { parent_id?: string | null }).parent_id
}

/** 组成员 id 列表：优先新字段，兼容旧 bookmark_ids；缺失返回空数组 */
export function readGroupBookmarkIds(g: WithLegacyBookmarkIds): string[] {
  return g.bookmarkIds || (g as WithLegacyBookmarkIds & { bookmark_ids?: string[] | null }).bookmark_ids || []
}
