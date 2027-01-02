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
    await expect(page.locator('.search-suggest-item').filter({ hasText: 'PDF' }).first()).toBeVisible()
    await page.keyboard.press('Escape')
    await page.getByTestId('lv-scope-cat').click()
    await shot(page, `${device}-scope-cat`)
    await page.getByTestId('lv-scope-all').click()

    // 再存同一页：写明在哪、多久前，可直接看原来那条
    await page.waitForTimeout(1500) // 等落盘
    await shareIn('换个名字')
    await expect(page.getByText('已经存过「论文检索」')).toBeVisible({ timeout: 15000 })
    await expect(page.locator('.undo-toast-detail')).toHaveText(/^未分类 · /)
    await shot(page, `${device}-duplicate`)
    await page.getByTestId('lv-toast-extra').click()
    await expect(page.getByTestId('lv-bm-title')).toHaveValue('论文检索')
  })
}

for (const [device, viewport] of [['pc', { width: 1280, height: 800 }], ['phone', { width: 375, height: 720 }]] as const) {
  test(`${device}：几百条书签里搜完清空，回到搜索前看的地方`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    await page.getByTestId('lv-card-grid').waitFor({ state: 'attached', timeout: 15000 })
    const bookmarks = Array.from({ length: 300 }, (_, i) => ({
      id: `m${i}`, title: `条目${i}`, url: `https://many${i}.example/`, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized',
      parentId: null, order: i, useCount: 0, attributes: {}, isExpanded: false, createdAt: i + 1, updatedAt: 1,
    }))
    await page.locator('#importFile').setInputFiles({ name: 'b.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({ bookmarks, siblingGroups: [], categories: [], customAttributes: [] })) })
    await page.getByTestId('lv-import-confirm').click()
    await expect(page.locator('.panel-count')).toContainText('30')
    const top = () => page.locator('#panelContent').evaluate((el) => Math.round(el.scrollTop))
    await page.locator('#panelContent').evaluate((el) => { el.scrollTop = 6000 })
    await expect.poll(top).toBe(6000)
    if (device === 'phone') await page.locator('#searchToggleBtn').click()
    const search = page.getByTestId('lv-search-input')
    await search.click()
    await search.fill('条目7')
    await expect(page.locator('#cardGrid .card-hl').first()).toBeVisible() // 真正开始搜了（下拉里先出现的是最近收藏）
    expect(await top()).toBeLessThan(100)
    await page.getByTestId('lv-search-clear').click()
    if (device === 'phone') await search.blur()
    await expect.poll(async () => Math.abs(await top() - 6000)).toBeLessThan(300)
    await expect(page.locator('#cardGrid [data-id]').first()).toBeVisible()
    await shot(page, `${device}-scroll-back`)
  })
}

for (const width of [320, 375, 1280]) {
  test(`宽 ${width}：重复提示的标题再长也不出屏，按钮完整可点`, async ({ page }) => {
    await page.setViewportSize({ width, height: 700 })
    const title = 'ExtremelyLongUnbrokenEnglishTitle'.repeat(4) + '最新免费在线图片处理工具大全合集推荐'.repeat(4)
    const url = `/app?ext_save=1&ext_save_url=${encodeURIComponent('https://long.example/x')}&ext_save_title=${encodeURIComponent(title)}`
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await expect(page.getByText('已存到本机「未分类」')).toBeVisible({ timeout: 15000 })
    await page.waitForTimeout(1500) // 等落盘
    await page.goto(url, { waitUntil: 'domcontentloaded' })
    await expect(page.locator('.undo-toast-detail')).toBeVisible({ timeout: 15000 })
    await shot(page, `dup-long-${width}`)
    const boxes = await page.locator('.undo-toast').evaluate((el) => [el, ...el.querySelectorAll('.undo-toast-text, .undo-toast-detail, button')].map((n) => { const r = n.getBoundingClientRect(); return [r.left, r.right, r.height] }))
    for (const [left, right] of boxes) {
      expect(left).toBeGreaterThanOrEqual(0)
      expect(right).toBeLessThanOrEqual(width)
    }
    expect(boxes[1][2]).toBeLessThan(60) // 标题最多两行
    await page.getByTestId('lv-toast-extra').click()
    await expect(page.getByTestId('lv-bm-modal')).toBeVisible()
  })
}

test('搜索框里 Tab 到清除按钮按回车，只清空不打开网站', async ({ page, context }) => {
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  await page.getByTestId('lv-card-grid').waitFor({ state: 'attached', timeout: 15000 })
  const search = page.getByTestId('lv-search-input')
  await search.click()
  await search.fill('GitHub')
  await expect(page.locator('.search-suggest-item').first()).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(page.getByTestId('lv-search-clear')).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(search).toHaveValue('')
  expect(context.pages()).toHaveLength(1)
})

for (const width of [375, 1280]) {
  test(`宽 ${width}：写不进本机时首页不说已存好，重试后存住且不重复`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 })
    await page.addInitScript(() => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (value, ...args) {
        if ((window as unknown as { __full?: boolean }).__full) throw new DOMException('full', 'QuotaExceededError')
        return put.call(this, value, ...args)
      }
    })
    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    const input = page.getByTestId('lv-retention-url')
    await input.waitFor({ timeout: 15000 })
    await page.evaluate(() => { (window as unknown as { __full?: boolean }).__full = true })
    await input.fill('https://full.example/')
    await page.getByTestId('lv-retention-add').click()
    const banner = page.locator('.ws-guide-banner')
    await expect(banner).toContainText('有内容还没写进本机')
    await expect(banner).not.toContainText('已存好')
    await expect(page.locator('.undo-toast')).toContainText('没能写入本机存储')
    await shot(page, `unsaved-${width}`)

    await page.evaluate(() => { (window as unknown as { __full?: boolean }).__full = false })
    await page.getByTestId('lv-retention-retry').click()
    await expect(page.getByTestId('lv-retention-retry')).toHaveCount(0)
    await expect(banner).toContainText('已存好')
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.locator('#cardGrid .card').filter({ hasText: 'full.example' })).toHaveCount(1, { timeout: 15000 })
  })
}
