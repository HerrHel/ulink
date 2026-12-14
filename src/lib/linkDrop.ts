/**
 * linkDrop.ts — 从网页 / 其他窗口拖进来的链接：识别与解析（纯函数，不碰 Store）
 *
 * 场景：浏览器扩展侧边栏里，把正在看的网页上的链接直接拖进与链保存；网页版同样适用。
 * 浏览器拖链接时会带 text/uri-list（网址）、text/html（<a href>文字</a>）与 text/plain。
 * dragover 阶段只能看到类型列表、读不到内容，所以「是不是链接拖动」只按类型判断。
 */
import { PAYLOAD_KEY } from '../config/constants.js'
import { safeHttpUrl } from './extPanel.js'

/** 是否为外部链接拖动：带网址、不是文件、不是站内卡片拖动 */
export function isLinkDrag(dt: Pick<DataTransfer, 'types'> | null | undefined): boolean {
  const types = dt?.types ? Array.from(dt.types) : []
  return types.includes('text/uri-list') && !types.includes('Files') && !types.includes(PAYLOAD_KEY)
}

export interface DroppedLink {
  url: string
  title: string
}

/** 从 text/html 里找指向该网址的链接文字；找不到返回 '' */
function anchorText(html: string, url: string): string {
  if (!html || typeof DOMParser === 'undefined') return ''
  try {
    const doc = new DOMParser().parseFromString(html, 'text/html')
    const anchors = Array.from(doc.querySelectorAll('a[href]'))
    const hit = anchors.find((a) => safeHttpUrl(a.getAttribute('href')) === url) || anchors[0]
    const text = (hit?.textContent || hit?.getAttribute('title') || '').replace(/\s+/g, ' ').trim()
    return text.slice(0, 300)
  } catch {
    return ''
  }
}

/**
 * 读取拖进来的链接（drop 时调用）。只接受 http(s)；javascript: 等一律丢弃。
 * 网址优先取 text/uri-list 的第一条（以 # 开头的是注释行），其次 text/plain 里的单个网址。
 */
export function readDroppedLink(dt: Pick<DataTransfer, 'getData'> | null | undefined): DroppedLink | null {
  if (!dt) return null
  const get = (type: string) => { try { return dt.getData(type) || '' } catch { return '' } }
  const fromList = get('text/uri-list').split(/\r?\n/).map((s) => s.trim()).find((s) => s && !s.startsWith('#')) || ''
  const plain = get('text/plain').trim()
  const url = safeHttpUrl(fromList) || (/^\S+$/.test(plain) ? safeHttpUrl(plain) : '')
  if (!url) return null
  return { url, title: anchorText(get('text/html'), url) }
}
