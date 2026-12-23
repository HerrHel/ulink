import { newBookmarkId } from './newId.js'

/** 普通新增共用，导入和恢复保留原始 ID 与时间。 */
export function bookmarkDefaults(order: number) {
  const now = Date.now()
  return { id: newBookmarkId(), order, useCount: 0, isExpanded: false, createdAt: now, updatedAt: now }
}
