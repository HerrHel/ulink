/** 笔记内嵌卡片显示层：首字母占位、反色只作用于看到的 DOM，不进笔记正文 */
import { describe, it, expect } from 'vitest'
import { Editor, Node } from '@tiptap/core'
import Document from '@tiptap/extension-document'
import Paragraph from '@tiptap/extension-paragraph'
import Text from '@tiptap/extension-text'
import type { DOMOutputSpec } from '@tiptap/pm/model'
import { inlineCardView } from '../../components/editor/inlineCardView.js'
import { FAVICON_PROVIDER_URL } from '../../config/urls.js'
import type { Bookmark } from '../../types.js'

const bm = (over: Partial<Bookmark> = {}) => ({ id: 'b1', title: '示例站', url: 'https://x.test', attributes: {}, ...over }) as Bookmark
const spec = (src = FAVICON_PROVIDER_URL + 'x.test'): DOMOutputSpec =>
  ['span', { class: 'group-inline-card', 'data-bm-id': 'b1' }, ['img', { src, alt: '' }], ['span', { class: 'gic-name' }, '示例站']]

describe('inlineCardView', () => {
  it('图标到之前显示首字母，加载后标记完成；占位不算进文字', () => {
    const { dom } = inlineCardView(spec(), bm())
    const logo = dom.querySelector<HTMLElement>('.gic-logo')!
    expect(logo.dataset.initial).toBe('示')
    expect('loaded' in logo.dataset).toBe(false)
    expect(dom.textContent).toBe('示例站')
    logo.querySelector('img')!.dispatchEvent(new Event('load'))
    expect('loaded' in logo.dataset).toBe(true)
  })

  it('图标服务按跨域方式加载，失败后退回普通方式只重试一次；自定义图标不加跨域', () => {
    const img = inlineCardView(spec(), bm()).dom.querySelector('img')!
    expect(img.getAttribute('crossorigin')).toBe('anonymous')
    img.dispatchEvent(new Event('error'))
    expect(img.hasAttribute('crossorigin')).toBe(false)
    img.dispatchEvent(new Event('error'))
    expect(img.getAttribute('src')).toBe(FAVICON_PROVIDER_URL + 'x.test')
    expect(inlineCardView(spec('https://cdn.test/a.png'), bm()).dom.querySelector('img')!.hasAttribute('crossorigin')).toBe(false)
  })

  it('有官方深色版的站点反色，用户手动关掉的以用户为准', () => {
    const load = (b: Bookmark) => {
      const img = inlineCardView(spec('data:image/svg+xml,x'), b).dom.querySelector('img')!
      img.dispatchEvent(new Event('load'))
      return img.classList.contains('dark-invert')
    }
    expect(load(bm({ url: 'https://github.com' }))).toBe(true)
    expect(load(bm({ url: 'https://github.com', attributes: { 'dark-invert': false } }))).toBe(false)
  })

  it('接到编辑器里：看到的有占位，导出的笔记正文没有，也不触发修改', async () => {
    let updates = 0
    const Card = Node.create({
      name: 'inlineCard', group: 'inline', inline: true, atom: true,
      addAttributes: () => ({ 'data-bm-id': { default: null } }),
      parseHTML: () => [{ tag: 'span.group-inline-card' }],
      renderHTML: () => spec(),
      addNodeView: () => () => inlineCardView(spec(), bm()),
    })
    const editor = new Editor({
      element: document.createElement('div'),
      extensions: [Document, Paragraph, Text, Card],
      content: '<p>看<span class="group-inline-card" data-bm-id="b1"></span></p>',
      onUpdate: () => { updates++ },
    })
    const before = editor.getHTML()
    expect(editor.view.dom.querySelector('.gic-logo')).not.toBeNull()
    editor.view.dom.querySelector('.gic-logo img')!.dispatchEvent(new Event('load'))
    await new Promise(r => setTimeout(r, 20))
    expect(editor.getHTML()).toBe(before)
    expect(before).not.toMatch(/gic-logo|data-loaded|crossorigin|dark-invert/)
    expect(updates).toBe(0)
    editor.destroy()
  })
})
