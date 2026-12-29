import { DOMSerializer, type DOMOutputSpec } from '@tiptap/pm/model'
import { analyzeImageElement, getOfficialDarkIcon, iconCors, retryWithoutCors } from '../../lib/iconAnalyzer.js'
import { displayText } from '../../utils.js'
import type { Bookmark } from '../../types.js'

/**
 * 笔记里内嵌书签卡片的「显示层」：图标没到之前显示首字母，深色模式下黑色图标反色。
 *
 * 只改编辑器里看到的 DOM，笔记正文仍由 renderHTML 序列化——正文会同步到其他设备，
 * 占位和加载状态一旦写进去，每次打开笔记都会被当成一次修改。
 */
export function inlineCardView(spec: DOMOutputSpec, bm?: Bookmark): { dom: HTMLElement } {
  const dom = DOMSerializer.renderSpec(document, spec).dom as HTMLElement
  const img = dom.querySelector('img')
  if (!img || !bm) return { dom }

  const logo = document.createElement('span')
  logo.className = 'gic-logo'
  logo.dataset.initial = Array.from(displayText(bm.title).trim())[0] || '?'
  img.replaceWith(logo)
  logo.appendChild(img)

  const cors = iconCors(img.getAttribute('src'))
  if (cors) img.crossOrigin = cors
  const forced = bm.attributes?.['dark-invert']
  img.addEventListener('load', () => {
    logo.dataset.loaded = ''
    // 这里固定用浅色版图标（GitHub 等），有官方深色版的就是黑色剪影，直接反色
    const invert = forced !== undefined ? !!forced : !!getOfficialDarkIcon(bm.url) || analyzeImageElement(img)
    img.classList.toggle('dark-invert', invert)
  })
  img.addEventListener('error', () => { retryWithoutCors(img) })
  return { dom }
}
