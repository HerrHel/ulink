/**
 * 把组笔记里内联卡片引用的旧 id 换成新 id。
 *
 * 笔记（TipTap HTML）用 `data-bm-id="<书签id>"` 引用书签、`data-bm-id="ref:<组id>"` 引用组。
 * 书签 / 组换了新 id 后不同步改写，这些卡片全都解析不到 → 显示「（已删除）」。
 * 映射不到的引用保持原样（编辑器照旧按已删除占位，保留恢复的可能）。
 */
export function remapNoteRefs(
  notes: string,
  bmIds: Map<string, string>,
  groupIds: Map<string, string> = new Map(),
): string {
  if (!notes || notes.indexOf('data-bm-id') === -1) return notes
  return notes.replace(/data-bm-id="([^"]*)"/g, (m, id: string) => {
    if (id.startsWith('ref:')) {
      const g = groupIds.get(id.slice(4))
      return g ? `data-bm-id="ref:${g}"` : m
    }
    const b = bmIds.get(id)
    return b ? `data-bm-id="${b}"` : m
  })
}
