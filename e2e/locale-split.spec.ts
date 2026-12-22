import { test, expect, type Page } from '@playwright/test'

// 文案拆包只在构建产物里生效，故只在 prod 模式（LV_E2E_PROD=1）跑
test.skip(!process.env.LV_E2E_PROD, '仅生产构建')

/** 页面可见文字与提示属性里不得出现未取到的键名（如 settings.xxx） */
async function expectNoRawKeys(page: Page) {
  const raw = await page.evaluate(() => {
    const attrs = [...document.querySelectorAll('[title],[aria-label],[placeholder]')]
      .flatMap((e) => ['title', 'aria-label', 'placeholder'].map((a) => e.getAttribute(a) || ''))
    const text = `${document.body.innerText}\n${attrs.join('\n')}`
    return text.match(/\b(?:ai|aiCmd|settings|purchase|apiTokens|e2e|vaultModal|recoveryKey|extPanel|shortcut)\.[a-z]\w+/g) || []
  })
  expect(raw).toEqual([])
}

test.describe('中文文案按需拆包（生产构建）', () => {
  test.use({ locale: 'zh-CN' })

  test('首页与设置各标签页没有露出键名', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByTestId('lv-card-grid')).toBeVisible({ timeout: 15000 })
    await expectNoRawKeys(page)

    // 设置：每个标签页都是各自的懒加载分包
    await page.getByTestId('lv-btn-settings').click()
    const drawer = page.getByTestId('lv-settings-drawer')
    await expect(drawer).toBeVisible()
    const tabs = drawer.locator('[data-testid^="settings-tab-"]')
    const n = await tabs.count()
    expect(n).toBeGreaterThan(4)
    for (let i = 0; i < n; i++) {
      await tabs.nth(i).click()
      await page.waitForTimeout(250)
      await expectNoRawKeys(page)
    }
  })

  test('购买弹窗与 AI 助手没有露出键名', async ({ page }) => {
    await page.goto('/app?upgrade=1')
    await expect(page.locator('[class*="pur-"]').first()).toBeVisible({ timeout: 15000 })
    await expectNoRawKeys(page)
    await page.goto('/')
    await page.getByTestId('rail-item-ai').click()
    await expect(page.locator('.ai-workspace, #aiWorkspace').first()).toBeVisible({ timeout: 15000 })
    await page.waitForTimeout(500)
    await expectNoRawKeys(page)
  })

  test('新增书签：预填能力懒加载后，输入网址仍自动填标题', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByTestId('lv-card-grid')).toBeVisible({ timeout: 15000 })
    await page.getByTestId('lv-add').click()
    await page.getByTestId('lv-bm-url').fill('https://github.com')
    await expect(page.getByTestId('lv-bm-title')).toHaveValue(/GitHub/i, { timeout: 5000 })
    await expectNoRawKeys(page)
  })
})
