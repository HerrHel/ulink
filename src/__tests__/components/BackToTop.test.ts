/**
 * BackToTop — 滚过阈值才出现，点击后让内容区回到顶部
 */
import { describe, it, expect, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { defineComponent, h, nextTick } from 'vue'
import BackToTop from '../../components/shell/BackToTop.vue'

// 按钮靠「同级的 .panel-content」找滚动容器，这里复刻 App.vue 的结构
const Stage = defineComponent({
  render: () => h('div', [h('div', { class: 'panel-content' }), h(BackToTop)]),
})

describe('BackToTop', () => {
  it('滚动超过阈值才显示，点击回到顶部', async () => {
    const w = mount(Stage, { attachTo: document.body })
    const content = (w.element as HTMLElement).querySelector<HTMLElement>('.panel-content')!
    const btn = (w.element as HTMLElement).querySelector<HTMLButtonElement>('.back-to-top')!
    const scrollTo = vi.fn()
    content.scrollTo = scrollTo as unknown as typeof content.scrollTo
    expect(btn.style.display).toBe('none')

    content.scrollTop = 900
    content.dispatchEvent(new Event('scroll'))
    await nextTick()
    expect(btn.style.display).not.toBe('none')

    btn.click()
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ top: 0 }))
    w.unmount()
  })
})
