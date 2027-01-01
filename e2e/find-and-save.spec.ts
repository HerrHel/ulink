/**
 * 找得到、存得明白：搜索默认搜全部、空搜索框列最近收藏、提示写明存到哪并可修改、重复时可查看原书签
 */
import { test, expect, type Page } from '@playwright/test'

test.beforeEach(async ({ page }) => {
  await page.route('https://api.xinac.net/**', (route) => route.abort())
  await page.addInitScript(() => {
    localStorage.setItem('lv_setup_done', '1')
    localStorage.setItem('lv_locale', 'zh-CN')
  })
})

const shot = async (page: Page, name: string) => {
  if (!process.env.SHOT) return
  await page.waitForTimeout(500)
  await page.screenshot({ path: `${process.env.SHOT}/${name}.png` })
}

for (const [device, viewport] of [['pc', { width: 1280, height: 800 }], ['phone', { width: 375, height: 720 }]] as const) {
  test(`${device}：存、找、重复查看`, async ({ page }) => {
    await page.setViewportSize(viewport)
    const shareIn = (title: string) => page.goto(`/app?ext_save=1&ext_save_url=${encodeURIComponent('https://find.example/x')}&ext_save_title=${encodeURIComponent(title)}`, { waitUntil: 'domcontentloaded' })
    await shareIn('论文检索')
    await expect(page.getByText('已存到本机「未分类」')).toBeVisible({ timeout: 15000 })
    await shot(page, `${device}-saved`)
    // 「修改」打开刚存的那条
    await page.getByTestId('lv-toast-extra').click()
    await expect(page.getByTestId('lv-bm-title')).toHaveValue('论文检索')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('lv-bm-modal')).toBeHidden()

    // 空搜索框列最近收藏，示例书签不算
    const search = page.getByTestId('lv-search-input')
    await search.click()
    await expect(page.locator('.search-suggest-item')).toHaveText([/论文检索/])
    await shot(page, `${device}-recent`)

    // 停在「未分类」也能搜到别的分类里的 GitHub
    await page.keyboard.press('Escape')
    if (device === 'phone') await page.locator('#hamburgerBtn').click()
    await page.locator('[data-cat-id="uncategorized"]').first().click()
    await search.fill('GitHub')
    await expect(page.getByTestId('lv-scope-all')).toHaveAttribute('aria-pressed', 'true')
    await expect(page.locator('#cardGrid').getByText('GitHub').first()).toBeVisible()
    await page.keyboard.press('Escape') // 只收起下拉
    await shot(page, `${device}-scope`)
    await search.fill('ilovepdf')
    await expect(page.locator('.search-suggest-item').first()).toBeVisible()
    await page.keyboard.press('Escape')
    await page.getByTestId('lv-scope-cat').click()
    await shot(page, `${device}-scope-cat`)
    await page.getByTestId('lv-scope-all').click()

    // 再存同一页：写明在哪、多久前，可直接看原来那条
    await page.waitForTimeout(1500) // 等落盘
    await shareIn('换个名字')
    await expect(page.getByText(/已经存过「论文检索」（未分类 · /)).toBeVisible({ timeout: 15000 })
    await shot(page, `${device}-duplicate`)
    await page.getByTestId('lv-toast-extra').click()
    await expect(page.getByTestId('lv-bm-title')).toHaveValue('论文检索')
  })
}
