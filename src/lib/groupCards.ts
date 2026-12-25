/**
 * groupCards — 组笔记里的书签卡片与成员名单对齐
 *
 * 组成员存在两处：bookmarkIds 是名单，笔记（TipTap HTML）里的内联卡片是用户看到的样子。
 * 只合并名单、整份推送笔记，会让他端已移出的卡片跟着旧笔记回来：看得见，名单里却没有，移除也没反应。
 */
import { isThreePartCipher } from '../crypto.js'

export interface CardPatch {
  /** 要去掉的书签 id */
  remove: readonly string[]
  /** 要补上的卡片 HTML（已存在的不重复加） */
  add?: readonly string[]
}

const ATTR = 'data-bm-id'
const parse = (html: string) => new DOMParser().parseFromString(html, 'text/html').body
const cards = (root: ParentNode) => [...root.querySelectorAll<HTMLElement>(`.group-inline-card[${ATTR}]`)]

/** 能当明文处理的非空笔记（锁定态的密文不能动） */
export function isPlainNotes(notes: unknown): notes is string {
  return typeof notes === 'string' && notes !== '' && !isThreePartCipher(notes)
}

export function hasCard(html: string | undefined, id: string): boolean {
  return isPlainNotes(html) && html.includes(ATTR) && cards(parse(html)).some(c => c.getAttribute(ATTR) === id)
}

/** 取出笔记里指定书签的卡片 HTML */
export function pickCards(html: unknown, ids: readonly string[]): string[] {
  if (!ids.length || !isPlainNotes(html)) return []
  const all = cards(parse(html))
  return ids.flatMap(id => all.find(c => c.getAttribute(ATTR) === id)?.outerHTML ?? [])
}

/**
 * 去掉书签卡片后的正文，用来判断「文字有没有改过」：卡片增减由成员合并负责，
 * 卡片里的标题图标随各端本地数据渲染，都不算改正文。
 */
export function noteText(html: string): string {
  // 书签备注是纯文本，原样比；组笔记是 HTML，插入 / 移除卡片会留下空格与空段落，一并抹平
  if (!html.startsWith('<')) return html
  const body = parse(html)
  for (const c of cards(body)) c.remove()
  for (const c of body.querySelectorAll('.group-inline-card')) c.innerHTML = ''
  return body.innerHTML.replace(/(?:&nbsp;|\s)+/g, ' ').replace(/<p> /g, '<p>').replace(/ <\/p>/g, '</p>')
    .replace(/<p><\/p>/g, '')
}

export function patchCards(html: string, { remove, add = [] }: CardPatch): string {
  if (!remove.length && !add.length) return html
  const body = parse(html)
  let changed = false
  for (const c of cards(body)) if (remove.includes(c.getAttribute(ATTR)!)) { c.remove(); changed = true }
  const has = new Set(cards(body).map(c => c.getAttribute(ATTR)))
  const missing = add.flatMap(h => cards(parse(h))).filter(c => !has.has(c.getAttribute(ATTR)))
  if (missing.length) {
    let last = body.lastElementChild
    if (last?.tagName !== 'P') last = body.appendChild(body.ownerDocument.createElement('p'))
    last.append(...missing)
    changed = true
  }
  return changed ? body.innerHTML : html
}
