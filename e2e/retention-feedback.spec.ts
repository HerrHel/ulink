import { test, expect, type Page } from '@playwright/test'
import { submitPasswordLogin } from './helpers/cloudbaseMock'
import { installCloudBaseSession } from './helpers/cloudbaseSession'

test.beforeEach(async ({ page }) => {
  await page.route('https://api.xinac.net/**', (route) => route.abort())
  await page.addInitScript(() => {
    localStorage.setItem('lv_setup_done', '1')
    localStorage.setItem('lv_locale', 'zh-CN')
  })
})

test.describe('浅层反馈与工作区留存提示', () => {
  test('侧栏底部反馈按钮直接打开反馈弹窗且不打开设置抽屉', async ({ page }) => {
    await page.route('**/send-feedback*', async (route) => {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify({ pow: { challenge: 'c', difficulty: 1, exp: 0, jti: 'j', signature: 's' } }),
      })
    })

    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 15000 })

    const feedbackBtn = page.getByTestId('rail-feedback-btn')
    await expect(feedbackBtn).toBeVisible()
    await feedbackBtn.click()

    await expect(page.locator('.sp-feedback-text')).toBeVisible({ timeout: 5000 })
    await expect(page.getByTestId('lv-settings-drawer')).not.toBeVisible()
    // 陷阱字段必须在屏幕外：真人看得见就会误填，反馈会被服务端静默丢弃
    await expect(page.locator('.sp-feedback-hp')).not.toBeInViewport()
  })

  test('访客本地保存过分享后常驻提示显示，可打开登录或关闭并持久化', async ({ page }) => {
    await page.addInitScript(() => {
      if (!sessionStorage.getItem('test_guest_share_seeded')) {
        localStorage.setItem('lv_guest_share_saved', '1')
        // 真实访客此时已有存下的书签；这里只种了标记，故关掉冷启动引导，单独验证分享提示
        localStorage.setItem('lv_cold_import_dismissed', '1')
        sessionStorage.setItem('test_guest_share_seeded', '1')
      }
    })

    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    const banner = page.getByTestId('lv-retention-banner')
    await expect(banner).toBeVisible({ timeout: 15000 })
    await expect(banner).toHaveAttribute('data-kind', 'guestShareSync')

    await page.getByTestId('lv-retention-login').click()
    await expect(page.locator('#authEmailInput')).toBeVisible({ timeout: 5000 })
    await page.keyboard.press('Escape')

    await page.getByTestId('lv-retention-dismiss').click()
    await expect(banner).toBeHidden({ timeout: 5000 })

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 15000 })
    await expect(banner).toBeHidden()
  })

  test('访客首次打开即见导入引导；导入后点 AI 整理先登录、不直接发请求，取消后提示保留', async ({ page }) => {
    let aiCalls = 0
    await page.route('**/mimo-chat*', (route) => { aiCalls++; return route.abort() })

    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    const banner = page.getByTestId('lv-retention-banner')
    await expect(banner).toHaveAttribute('data-kind', 'coldStartImport', { timeout: 15000 })
    // 测试浏览器是 Chromium 而非 Edge：不给扩展入口；上手指南不再重复给导入按钮
    await expect(page.getByTestId('lv-retention-edge')).toHaveCount(0)
    await expect(page.getByTestId('lv-guide-import')).toHaveCount(0)

    const links = Array.from({ length: 12 }, (_, i) => `<DT><A HREF="https://site${i}.example.com/">站点${i}</A>`).join('\n')
    await page.locator('#importFile').setInputFiles({
      name: 'bookmarks.html',
      mimeType: 'text/html',
      buffer: Buffer.from(`<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n${links}\n</DL><p>`),
    })
    await expect(banner).toHaveAttribute('data-kind', 'aiOrganizeImport', { timeout: 10000 })

    const aiBtn = page.getByTestId('lv-retention-ai')
    await expect(aiBtn).toHaveCSS('color', 'rgb(255, 255, 255)')
    await aiBtn.click()
    await expect(page.locator('#authEmailInput')).toBeVisible({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await expect(page.locator('#authEmailInput')).toBeHidden({ timeout: 5000 })
    await expect(banner).toHaveAttribute('data-kind', 'aiOrganizeImport')
    expect(aiCalls).toBe(0)
  })

  const importLinks = (page: Page, n: number) => page.locator('#importFile').setInputFiles({
    name: 'bookmarks.html',
    mimeType: 'text/html',
    buffer: Buffer.from('<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n'
      + Array.from({ length: n }, (_, i) => `<DT><A HREF="https://site${i}.example.com/">站点${i}</A>`).join('\n')
      + '\n</DL><p>'),
  })

  test('访客存满 5 个书签后提醒登录；关闭后刷新也不再出现', async ({ page }) => {
    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    const banner = page.getByTestId('lv-retention-banner')
    await expect(banner).toHaveAttribute('data-kind', 'coldStartImport', { timeout: 15000 })
    await importLinks(page, 6)
    await expect(banner).toHaveAttribute('data-kind', 'guestLocalSync', { timeout: 10000 })
    await expect(banner).toContainText('6 个书签只存在这个浏览器里')

    await page.getByTestId('lv-retention-login').click()
    await expect(page.locator('#authEmailInput')).toBeVisible({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await page.getByTestId('lv-retention-dismiss').click()
    await expect(banner).toBeHidden({ timeout: 5000 })

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByText('站点0').first()).toBeVisible({ timeout: 15000 })
    await expect(banner).toBeHidden()
  })

  test('关掉 AI 整理提示后不紧接着提醒登录，下次打开才提醒', async ({ page }) => {
    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    const banner = page.getByTestId('lv-retention-banner')
    await expect(banner).toBeVisible({ timeout: 15000 })
    await importLinks(page, 12)
    await expect(banner).toHaveAttribute('data-kind', 'aiOrganizeImport', { timeout: 10000 })
    await page.getByTestId('lv-retention-dismiss').click()
    await expect(banner).toBeHidden({ timeout: 5000 })

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(banner).toHaveAttribute('data-kind', 'guestLocalSync', { timeout: 15000 })
  })

  test('访客点 AI 整理后完成登录，自动接着整理且只发一次', async ({ page }) => {
    const cb = await installCloudBaseSession(page)
    let aiCalls = 0
    await page.route((u) => /\/(functions\/v1\/)?mimo-chat$/.test(u.pathname), async (route) => {
      const req = route.request()
      // stream:false 是后台辅助请求（改写检索词等），只数用户可见的对话请求
      if (req.method() === 'POST' && req.postDataJSON()?.stream !== false) aiCalls++
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' },
        body: 'data: {"choices":[{"delta":{"content":"分类建议已备好"}}]}\n\ndata: [DONE]\n\n',
      })
    })

    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    const banner = page.getByTestId('lv-retention-banner')
    await expect(banner).toBeVisible({ timeout: 15000 })
    const links = Array.from({ length: 12 }, (_, i) => `<DT><A HREF="https://site${i}.example.com/">站点${i}</A>`).join('\n')
    await page.locator('#importFile').setInputFiles({
      name: 'bookmarks.html',
      mimeType: 'text/html',
      buffer: Buffer.from(`<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n${links}\n</DL><p>`),
    })
    await expect(banner).toHaveAttribute('data-kind', 'aiOrganizeImport', { timeout: 10000 })
    await page.getByTestId('lv-retention-ai').click()
    await submitPasswordLogin(page, cb.user.email)

    await expect(page.getByText('刚导入的 12 个书签').first()).toBeVisible({ timeout: 15000 })
    await expect(banner).toBeHidden()
    await expect.poll(() => aiCalls, { timeout: 10000 }).toBe(1)
  })

  test.describe('手机触屏', () => {
    test.use({ viewport: { width: 375, height: 812 }, hasTouch: true, isMobile: true })

    test('关掉横幅后上手指南的导入按钮恢复', async ({ page }) => {
      await page.goto('/app', { waitUntil: 'domcontentloaded' })
      await expect(page.getByTestId('lv-retention-banner')).toBeVisible({ timeout: 15000 })
      await expect(page.getByTestId('lv-guide-import')).toHaveCount(0)
      await page.getByTestId('lv-retention-dismiss').click()
      await expect(page.getByTestId('lv-guide-import')).toBeVisible()
    })

    test('主推粘贴网址、不推荐扩展；「+」好点且工具栏不压住内容', async ({ page }) => {
      await page.goto('/app', { waitUntil: 'domcontentloaded' })
      const banner = page.getByTestId('lv-retention-banner')
      await expect(banner).toHaveAttribute('data-kind', 'coldStartImport', { timeout: 15000 })
      await expect(page.getByTestId('lv-retention-add')).toBeVisible()
      await expect(page.getByTestId('lv-retention-import')).toBeVisible()
      await expect(page.getByTestId('lv-retention-edge')).toHaveCount(0)

      // 外观保持小巧，点击区域比看到的大：按钮上下各 6px 处也应点中它
      await expect.poll(() => page.getByTestId('lv-add').evaluate((el) => {
        const r = el.getBoundingClientRect()
        const x = r.x + r.width / 2
        return [r.top - 6, r.bottom + 6].every((y) => el.contains(document.elementFromPoint(x, y)))
      })).toBe(true)
      const bar = await page.locator('.filter-row').boundingBox()
      const top = await banner.boundingBox()
      expect(top!.y).toBeGreaterThanOrEqual(bar!.y + bar!.height)
    })
  })
})
