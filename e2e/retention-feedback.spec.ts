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
  test('侧栏底部入口经消息窗口打开反馈弹窗，且不打开设置抽屉', async ({ page }) => {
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
    await page.getByTestId('lv-messages-write').click()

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
    await page.route('**/ai-chat*', (route) => { aiCalls++; return route.abort() })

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
    await page.getByTestId('lv-import-confirm').click()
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

  const importLinks = async (page: Page, n: number) => {
    await page.locator('#importFile').setInputFiles({
      name: 'bookmarks.html',
      mimeType: 'text/html',
      buffer: Buffer.from('<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n'
        + Array.from({ length: n }, (_, i) => `<DT><A HREF="https://site${i}.example.com/">站点${i}</A>`).join('\n')
        + '\n</DL><p>'),
    })
    await page.getByTestId('lv-import-confirm').click()
  }

  test('访客存满 5 个书签后提醒登录；关闭后刷新也不再出现', async ({ page }) => {
    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    const banner = page.getByTestId('lv-retention-banner')
    await expect(banner).toHaveAttribute('data-kind', 'coldStartImport', { timeout: 15000 })
    await importLinks(page, 6)
    // 第一天先教在网页上直接存；关掉后本次不接着弹，下次打开才提醒登录
    await expect(banner).toHaveAttribute('data-kind', 'webSave', { timeout: 10000 })
    await expect(banner).toContainText('6 个书签已导入')
    await page.getByTestId('lv-retention-dismiss').click()
    await expect(banner).toBeHidden({ timeout: 5000 })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(banner).toHaveAttribute('data-kind', 'guestLocalSync', { timeout: 15000 })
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

  test('存下第一个后教用书签栏按钮；从别的网页存成后，原页面显示完成', async ({ page, context }) => {
    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    const banner = page.getByTestId('lv-retention-banner')
    await expect(banner).toHaveAttribute('data-kind', 'coldStartImport', { timeout: 15000 })
    await page.getByTestId('lv-retention-url').fill('https://first.example.com/')
    await page.getByTestId('lv-retention-add').click()
    await expect(banner).toHaveAttribute('data-kind', 'webSave', { timeout: 10000 })

    // 真实拖动：浏览器放进书签栏的就是这个网址和名字
    const drag = page.getByTestId('lv-web-save-drag')
    await page.evaluate(() => {
      document.addEventListener('dragstart', (e) => {
        const d = e.dataTransfer!
        ;(window as never as { __drag: string[] }).__drag = [d.getData('text/uri-list'), String(e.defaultPrevented)]
      })
    })
    await drag.hover()
    await page.mouse.down()
    await page.mouse.move(400, 300, { steps: 5 })
    await page.mouse.up()
    const [code, prevented] = await page.evaluate(() => (window as never as { __drag: string[] }).__drag)
    expect(code).toMatch(/^javascript:void/)
    expect(prevented).toBe('false')

    await drag.click()
    await expect(banner).toContainText('拖到浏览器的书签栏')

    await context.route('https://other.example.com/**', (r) => r.fulfill({ contentType: 'text/html; charset=utf-8', body: '<title>别处的网页</title>hi' }))
    const other = await context.newPage()
    await other.goto('https://other.example.com/a?x=1&y=2')
    const [saved] = await Promise.all([
      context.waitForEvent('page'),
      other.evaluate((c) => { new Function(c)() }, (await drag.getAttribute('href'))!.replace(/^javascript:/, '')),
    ])
    await expect(saved.getByText('别处的网页').first()).toBeVisible({ timeout: 20000 })
    await expect(banner).toContainText('存好了，以后看到想留的就这样存', { timeout: 10000 })
    await page.getByTestId('lv-retention-dismiss').click()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 15000 })
    await expect(page.locator('[data-kind="webSave"]')).toHaveCount(0)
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
    await expect(banner).toHaveAttribute('data-kind', 'webSave', { timeout: 15000 })
    await page.getByTestId('lv-retention-dismiss').click()
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(banner).toHaveAttribute('data-kind', 'guestLocalSync', { timeout: 15000 })
  })

  test('访客点 AI 整理后登录，直接得到分类方案；应用后剩下的继续提示，刷新仍在', async ({ page }) => {
    const cb = await installCloudBaseSession(page)
    let chatCalls = 0
    let classifyCalls = 0
    await page.route((u) => /\/(functions\/v1\/)?ai-chat$/.test(u.pathname), async (route) => {
      const req = route.request()
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
      if (req.method() !== 'POST') return route.fulfill({ status: 204, headers: cors })
      const body = req.postDataJSON()
      if (!String(body?.messages?.[0]?.content).includes('书签归类助手')) {
        if (body?.stream !== false) chatCalls++
        return route.fulfill({ status: 200, headers: cors, contentType: 'text/event-stream', body: 'data: [DONE]\n\n' })
      }
      classifyCalls++
      const picks = Array.from({ length: 12 }, (_, i) => ({ i: i + 1, c: '测试站', n: 1 }))
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: JSON.stringify({ choices: [{ message: { content: JSON.stringify(picks) } }] }),
      })
    })

    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    const banner = page.getByTestId('lv-retention-banner')
    await expect(banner).toBeVisible({ timeout: 15000 })
    await importLinks(page, 24)
    await expect(banner).toContainText('24 个书签还没分类', { timeout: 10000 })
    await page.getByTestId('lv-retention-ai').click()
    await submitPasswordLogin(page, cb.user.email)

    // 走「整理未分类」方案卡片，不是普通聊天；整理期间横幅收起
    const apply = page.locator('.diff-apply-btn')
    await expect(apply).toBeVisible({ timeout: 15000 })
    await expect(banner).toBeHidden()
    expect(classifyCalls).toBe(1)
    expect(chatCalls).toBe(0)

    await apply.click()
    await expect(apply).toBeHidden({ timeout: 10000 })
    // 应用后直接给出下一步：补齐备注和标签
    await expect(page.locator('.chat-flow-text').last()).toContainText('个书签缺备注或标签')
    await expect(page.locator('.suggested-reply-pill')).toHaveText(['补齐备注和标签'])
    if (process.env.LV_SHOT) await page.screenshot({ path: process.env.LV_SHOT + '-organize.png' })
    await page.locator('#detailPanel .chat-btn-icon.close-btn, .detail-panel .chat-btn-icon.close-btn').last().click()
    await expect(banner).toContainText('12 个书签还没分类', { timeout: 10000 })

    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(banner).toContainText('12 个书签还没分类', { timeout: 15000 })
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
