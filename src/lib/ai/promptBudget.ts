/**
 * promptBudget — 把附加材料（卡片 / 附件正文 / 媒体说明）压进单条消息的字数预算（纯函数）
 *
 * 原先是「拼成一整段再从尾部一刀切」：长附件会把后面的媒体说明整段挤掉，
 * 还会切掉隔离结束标记，让后面的用户问题落进「不可信数据」里。
 */
import { UNTRUSTED_DATA_CLOSE, UNTRUSTED_DATA_OPEN } from './mimoPrompt.js'

/** 截断后至少要剩这么多正文，否则整段换成截断说明 */
const MIN_BODY = 40

/** 截到 max（UTF-16 长度，与服务端计数一致），不切开代理对 */
function cut(text: string, max: number): string {
  const end = /[\uD800-\uDBFF]/.test(text[max - 1] || '') ? max - 1 : max
  return text.slice(0, Math.max(0, end))
}

function truncateSection(section: string, max: number, notice: string): string {
  if (section.length <= max) return section
  const wrapped = section.includes(UNTRUSTED_DATA_OPEN)
  const tail = wrapped ? `${notice}\n${UNTRUSTED_DATA_CLOSE}` : notice
  const minBody = wrapped ? section.indexOf(UNTRUSTED_DATA_OPEN) + UNTRUSTED_DATA_OPEN.length + MIN_BODY : MIN_BODY
  const room = max - tail.length
  if (room < minBody) return cut(notice.trim(), max)
  const body = cut(section, room)
  // 切点之前标记已经闭合的，不再补一个多余的结束标记
  const open = body.lastIndexOf(UNTRUSTED_DATA_OPEN) > body.lastIndexOf(UNTRUSTED_DATA_CLOSE)
  return body + (open ? tail : notice)
}

/** 短的先足额保留，剩下的预算由长的平分；返回按原顺序以换行拼接、总长不超过 budget 的文本 */
export function fitPromptSections(sections: string[], budget: number, notice: string): string {
  const list = sections.filter(Boolean)
  let left = Math.max(0, budget - Math.max(0, list.length - 1))
  const out = [...list]
  const order = list.map((_, i) => i).sort((a, b) => list[a].length - list[b].length)
  order.forEach((idx, n) => {
    out[idx] = truncateSection(list[idx], Math.floor(left / (order.length - n)), notice)
    left -= out[idx].length
  })
  return out.filter(Boolean).join('\n')
}
