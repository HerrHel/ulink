import { test, expect, devices, type Page } from '@playwright/test'

/** 手机新访客存第一条网址：引导 → 粘贴分享文字 → 保存；以及安卓系统「分享到与链」。 */
const { defaultBrowserType: _b, ...pixel } = devices['Pixel 7']
test.use(pixel)

test.beforeEach(async ({ page }) => {
  await page.route('https://api.xinac.net/**', (route) => route.abort())
  await page.addInitScript(() => {
    localStorage.setItem('lv_setup_done', '1')
    localStorage.setItem('lv_locale', 'zh-CN')
  })
})

const card = (page: Page, text: string) => page.getByTestId('lv-card-grid').getByText(text, { exact: false }).first()

test('手机引导里直接粘贴 B 站分享文字，一步存下并接着引导', async ({ page }) => {
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  const banner = page.getByTestId('lv-retention-banner')
  await expect(banner).toContainText('先存一个你常用的网址', { timeout: 15000 })
  const url = page.getByTestId('lv-retention-url')
  await url.fill('没有网址')
  await page.getByTestId('lv-retention-add').click()
  await expect(banner).toContainText('没认出网址')

  await url.fill('【三分钟学会做饭-哔哩哔哩】 https://b23.tv/AbC123')
  await page.getByTestId('lv-retention-add').click()
  await expect(card(page, '三分钟学会做饭')).toBeVisible()
  await expect(page.locator('.modal-mask.open')).toHaveCount(0)
  await expect(banner).toHaveAttribute('data-kind', 'keepSaving')
  await expect(banner).toContainText('已存好：三分钟学会做饭')
  await expect(url).toHaveValue('')

  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(card(page, '三分钟学会做饭')).toBeVisible({ timeout: 15000 })
  await expect(banner).toContainText('已存好 1 个')
})

test('弱网：标题识别数据没下载完也能马上存下', async ({ page }) => {
  await page.route(/smartPrefill|bookmarkAssist|quickSave-/, () => { /* 一直不回应 */ })
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  await page.getByTestId('lv-retention-url').fill('zhihu.com', { timeout: 15000 })
  await page.getByTestId('lv-retention-add').click()
  await expect(page.getByTestId('lv-retention-banner')).toContainText('已存好：zhihu.com', { timeout: 6000 })
})

test('只有网址、读不到标题时请用户自己写，不填平台通用名', async ({ page }) => {
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 15000 })
  await page.getByTestId('lv-add').click()
  await page.getByTestId('lv-bm-url').fill('https://www.bilibili.com/video/BV1a')
  const title = page.getByTestId('lv-bm-title')
  await expect(title).toHaveAttribute('placeholder', /没读到标题/, { timeout: 15000 })
  await expect(title).toHaveValue('')
})

test('安卓「分享到与链」把网址放在 text 里也能存下', async ({ page }) => {
  await page.goto('/app?text=' + encodeURIComponent('【周末去哪玩】 https://b23.tv/XyZ'), { waitUntil: 'domcontentloaded' })
  await expect(card(page, '周末去哪玩')).toBeVisible({ timeout: 15000 })
  expect(new URL(page.url()).search).toBe('')
})
