/** 只接受少量短文本，模型提供的字符串不能直接成为内部属性 ID。 */
export function candidateTags(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const names = new Map<string, string>()
  for (const item of input) {
    if (typeof item !== 'string') continue
    const tag = item.trim().replace(/^#+/, '').trim()
    if (!tag || tag.length > 24 || /[<>\r\n]/.test(tag)) continue
    const key = tag.toLowerCase()
    if (!names.has(key)) names.set(key, tag)
    if (names.size === 3) break
  }
  return [...names.values()]
}
