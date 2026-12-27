import { test, expect } from '@playwright/test'

/**
 * 顶栏搜索的真实布局回归：建议下拉曾被筛选栏整个压住（搜索框层级 5、筛选栏 100），
 * 看不清也点不到；这类层叠问题 jsdom 单测测不出来。
 */
for (const [name, size] of [['桌面', { width: 1280, height: 800 }], ['手机', { width: 390, height: 844 }]] as const) {
  test(`${name}：建议下拉在最上层，能看见也能点到`, async ({ page }) => {
    await page.setViewportSize(size)
    await page.goto('/app')
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 15000 })
    await page.locator('.search-input').fill('github')
    const option = page.locator('.search-suggest-item').first()
    await expect(option).toBeVisible()
    // 命中检测取这一项的中心点：被别的层盖住时拿到的是别的元素
    await expect
      .poll(() =>
        option.evaluate((el) => {
          const r = el.getBoundingClientRect()
          return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2))
        }),
      )
      .toBe(true)

    await page.getByTestId('lv-search-clear').click()
    await expect(page.locator('.search-input')).toHaveValue('')
    await expect(page.locator('.search-input')).toBeFocused()
    await expect(option).toBeHidden()
  })
}
