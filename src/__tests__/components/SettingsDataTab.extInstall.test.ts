/**
 * SettingsDataTab — 「浏览器扩展」安装入口：只给没在侧边栏里的电脑用户显示
 */
import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import SettingsDataTab from '../../components/shell/settings/SettingsDataTab.vue'
import { EDGE_ADDON_URL } from '../../config/urls'
import { useExtPanelStore } from '../../stores/extPanel'

const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36'

function mountTab(ua: string, active = false) {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(ua)
  useExtPanelStore().active = active
  return mount(SettingsDataTab)
}
const link = '[data-testid="lv-ext-install"]'

afterEach(() => vi.restoreAllMocks())

describe('设置 → 数据：浏览器扩展入口', () => {
  it('Edge 电脑版直达商店', () => {
    expect(mountTab(`${CHROME} Edg/149.0.0.0`).find(link).attributes('href')).toBe(EDGE_ADDON_URL)
  })

  it('其他电脑浏览器打开说明页', () => {
    expect(mountTab(CHROME).find(link).attributes('href')).toBe('/extension-guide.html')
  })

  it('手机和扩展侧边栏里不显示', () => {
    expect(mountTab('Mozilla/5.0 (Linux; Android 14) Chrome/149.0.0.0 Mobile Safari/537.36 EdgA/149.0.0.0').find(link).exists()).toBe(false)
    expect(mountTab(`${CHROME} Edg/149.0.0.0`, true).find(link).exists()).toBe(false)
  })

  it('说明页的安装按钮与应用内使用同一个商店地址，站内锚点都存在', () => {
    const html = readFileSync('public/extension-guide.html', 'utf8')
    expect(html).toContain(`href="${EDGE_ADDON_URL}"`)
    for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) expect(html).toContain(`id="${id}"`)
  })
})
