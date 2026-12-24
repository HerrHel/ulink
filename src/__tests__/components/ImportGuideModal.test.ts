import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mount } from '@vue/test-utils'
import ImportGuideModal from '../../components/modals/ImportGuideModal.vue'
import { importGuideOpen } from '../../lib/retentionPrompts.js'
import { setLocale } from '../../i18n/index.js'

const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'
const MAC_SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15'
const open = (ua: string) => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
  importGuideOpen.value = true
  return mount(ImportGuideModal, { attachTo: document.body })
}

describe('ImportGuideModal', () => {
  beforeEach(() => setLocale('zh-CN'))
  afterEach(() => { vi.restoreAllMocks(); document.body.innerHTML = ''; importGuideOpen.value = false })

  it.each([
    [WIN, 'chrome', '导出书签'],
    [`${WIN} Edg/149.0.0.0`, 'edge', '导出收藏夹'],
    [`${WIN} QQBrowser/19.0`, 'other', '保存为 HTML'],
    [MAC_SAFARI, 'safari', '压缩包'],
  ])('默认选中正在用的浏览器：%s → %s', (ua, id, text) => {
    const w = open(ua)
    expect(w.find('.ig-tab.active').attributes('data-testid')).toBe(`lv-import-guide-${id}`)
    expect(w.find('.ig-steps').text()).toContain(text)
    w.unmount()
  })

  it('可切换浏览器；选择文件时关闭弹窗并打开文件选择', async () => {
    const input = document.createElement('input')
    input.type = 'file'
    input.id = 'importFile'
    document.body.appendChild(input)
    const click = vi.spyOn(input, 'click').mockImplementation(() => {})
    const w = open(WIN)
    await w.find('[data-testid="lv-import-guide-firefox"]').trigger('click')
    expect(w.find('.ig-steps').text()).toContain('导入和备份')
    await w.find('[data-testid="lv-import-guide-choose"]').trigger('click')
    expect(click).toHaveBeenCalledTimes(1)
    expect(input.accept).toBe('.json,.html,.htm,.csv')
    expect(importGuideOpen.value).toBe(false)
    w.unmount()
  })

  it('Esc 只关闭自己', () => {
    const w = open(WIN)
    const outer = vi.fn()
    document.addEventListener('keydown', outer)
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    document.removeEventListener('keydown', outer)
    expect(importGuideOpen.value).toBe(false)
    expect(outer).not.toHaveBeenCalled()
    w.unmount()
  })
})
