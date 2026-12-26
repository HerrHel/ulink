/**
 * 分享页渲染的安全契约：笔记里写不完整的标签不得原样输出、不在分享范围内的书签卡片不显示、
 * 页面自带的内联脚本在 CSP 里都有哈希。
 */
import { describe, it, expect } from 'vitest'
import { renderSharePage, scrubGroupCards } from '../../functions/_lib/share-render'

const render = (notes: string, bookmarks: Record<string, unknown>[] = []) => renderSharePage(
  { id: 'g1', name: 'n', notes, bookmark_ids: [] } as never, bookmarks as never,
  'https://ulink.ren/s/g1', 'https://ulink.ren',
)
const dom = (html: string) => new DOMParser().parseFromString(html, 'text/html')
const card = (id: string, name: string) =>
  `<span class="group-inline-card" data-bm-id="${id}"><img src="https://x.test/i.png" alt=""><span class="gic-name">${name}</span></span>`

describe('不闭合的标签', () => {
  it.each([
    `<a href="https://example.test" x=`,
    `<img src=x x=`,
    `<meta name="x" content="y" x=`,
    `<script x=`,
    `<a href="https://example.test"<b>`,
  ])('按文字显示：%s', (payload) => {
    const area = dom(render(`<p>正文</p>${payload}`)).querySelector('.focus-notes')!
    expect(area.querySelectorAll('a, img, meta, script')).toHaveLength(0)
    expect(area.textContent).toContain('正文')
  })

  it('属性值里带 > 或 < 的正常标签不受影响', () => {
    const area = dom(render('<p data-x="a>b<c">好</p><p>1 < 2</p>')).querySelector('.focus-notes')!
    expect(area.textContent).toBe('好1 < 2')
  })
})

describe('不在分享范围内的书签卡片', () => {
  const notes = `<p>前${card('gone', '假机密')}中${card('ok', '公开项')}后</p>`

  it('整张去掉，范围内的保留', () => {
    const out = scrubGroupCards({ notes }, [{ id: 'ok' }]).notes as string
    expect(out).not.toContain('假机密')
    expect(out).toContain('公开项')
    expect(out.startsWith('<p>前中')).toBe(true)
  })

  it('页面正文与页面内嵌数据里都没有', () => {
    expect(render(notes, [{ id: 'ok', title: '公开项', url: 'https://ok.test' }])).not.toContain('假机密')
  })

  it('卡片没闭合时从它开始整段丢弃', () => {
    const out = scrubGroupCards({ notes: '前<span class="group-inline-card" data-bm-id="gone">假机密' }, []).notes
    expect(out).toBe('前')
  })
})
