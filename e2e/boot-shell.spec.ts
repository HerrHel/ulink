import { test, expect, type Page, type Route } from '@playwright/test'

// 样式表后移与 CSP 哈希只在构建产物里生效，故只在 prod 模式（LV_E2E_PROD=1）跑
test.describe('静态首屏（生产构建）', () => {
  test.skip(!process.env.LV_E2E_PROD && process.env.npm_lifecycle_event !== 'test:e2e:prod', '仅生产构建')

  test('应用脚本未到时先画骨架并用已存的深色主题；到达后骨架被替换、无 CSP 拦截、内容不跳动', async ({ page }) => {
    const cspErrors: string[] = []
    page.on('console', (m) => { if (/Content Security Policy/.test(m.text())) cspErrors.push(m.text()) })
    await page.addInitScript(() => {
      localStorage.setItem('lv_theme', 'dark')
      const w = window as unknown as { __cls: number }
      w.__cls = 0
      new PerformanceObserver((l) => {
        for (const e of l.getEntries()) w.__cls += (e as unknown as { value: number }).value
      }).observe({ type: 'layout-shift', buffered: true })
    })
    let release = () => {}
    const gate = new Promise<void>((r) => { release = r })
    await page.route('**/assets/**', async (route) => { await gate; await route.continue() })

    await page.goto('/', { waitUntil: 'commit' })
    await expect(page.locator('.boot')).toBeVisible({ timeout: 10000 })
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark')

    release()
    await expect(page.getByTestId('lv-card-grid')).toBeVisible({ timeout: 15000 })
    await expect(page.getByTestId('lv-retention-banner')).toBeVisible()
    await expect(page.locator('.boot')).toHaveCount(0)
    await expect(page.locator('link[href="/fonts/gf.css"]')).toHaveCount(1)
    expect(cspErrors).toEqual([])
    expect(await page.evaluate(() => (window as unknown as { __cls: number }).__cls)).toBeLessThan(0.1)
  })

  test.describe('命令面板还没下载完', () => {
    // SW 预缓存会替页面取分包，拦截不到
    // 固定中文：英文文案是动态分包，会被下面一起卡住，应用起不来
    test.use({ serviceWorkers: 'block', locale: 'zh-CN' })

    test('这时按的 Ctrl+K 不丢：下载完自动打开并可直接输入', async ({ page }) => {
      let release = () => {}
      const gate = new Promise<void>((r) => { release = r })
      // 模拟弱网：只有首屏 HTML 点名的脚本到了，其余懒加载分包都还在路上
      const html = await (await page.request.get('/app')).text()
      await page.route('**/assets/*.js', async (route) => {
        const name = new URL(route.request().url()).pathname.split('/').pop()!
        if (!html.includes(name)) await gate
        await route.continue()
      })
      // 不等 load：第三方站点图标很慢，被卡住的分包也可能挡住 load
      await page.goto('/app', { waitUntil: 'commit' })
      await expect(page.getByTestId('lv-card-grid').locator('[data-id]').first()).toBeVisible({ timeout: 15000 })
      await page.keyboard.press('Control+k')
      await expect(page.getByTestId('lv-cmd-input')).toHaveCount(0)
      await expect(page.getByText('命令面板加载中')).toBeVisible()

      release()
      const input = page.getByTestId('lv-cmd-input')
      await expect(input).toBeVisible({ timeout: 10000 })
      await expect(input).toBeFocused()
      // 挂载后由面板自己接管：再按一次即关闭，不会被两处监听各处理一遍
      await page.keyboard.press('Control+k')
      await expect(page.locator('.cmd-mask')).not.toHaveClass(/\bopen\b/)
    })
  })

  test.describe('登录弹窗还没下载完', () => {
    test.use({ serviceWorkers: 'block', locale: 'zh-CN' })

    /** 只放行首屏 HTML 点名的脚本，其余懒加载分包交给 onLazy 处理；返回懒加载脚本的请求顺序 */
    async function openWithLazy(page: Page, onLazy: (route: Route, name: string) => Promise<void>) {
      const order: string[] = []
      const html = await (await page.request.get('/app')).text()
      await page.route('https://api.xinac.net/**', (route) => route.abort())
      await page.route('**/assets/*.js', async (route) => {
        const name = new URL(route.request().url()).pathname.split('/').pop()!
        if (html.includes(name)) return route.continue()
        order.push(name)
        await onLazy(route, name)
      })
      await page.goto('/app', { waitUntil: 'commit' })
      await expect(page.getByTestId('lv-card-grid').locator('[data-id]').first()).toBeVisible({ timeout: 15000 })
      return order
    }
    const clickLogin = (page: Page) => page.getByRole('button', { name: /登录账号/ }).first().click()

    test('点登录立刻有反馈，可取消；到达后换成真弹窗并可直接输入；未登录时排在其他弹窗之前下载', async ({ page }) => {
      let release = () => {}
      const gate = new Promise<void>((r) => { release = r })
      const order = await openWithLazy(page, async (route) => { await gate; await route.continue() })
      // 浏览器同时只开 6 个连接，全卡住时后面的分包连请求都发不出去：登录弹窗必须排进最前面几个
      await expect.poll(() => order.slice(0, 3).some((n) => n.startsWith('AuthModal-'))).toBe(true)

      const holder = page.getByTestId('lv-auth-placeholder')
      await clickLogin(page)
      await expect(holder).toContainText('正在打开登录')
      await holder.getByRole('button', { name: '关闭' }).click()
      await expect(holder).toHaveCount(0)

      await clickLogin(page)
      await expect(holder).toBeVisible()
      release()
      await expect(page.locator('#authEmailInput')).toBeFocused({ timeout: 10000 })
      await expect(holder).toHaveCount(0)
    })

    test('下载失败且自动刷新也没救回来：给出原因和「刷新重试」', async ({ page }) => {
      let down = true
      await openWithLazy(page, (route, name) => (down && name.startsWith('AuthModal-') ? route.abort() : route.continue()))
      const holder = page.getByTestId('lv-auth-placeholder')
      // 首次失败可能触发一次整页自愈刷新，把刚打开的占位带走：没了就再点一次
      await expect(async () => {
        if (!(await holder.isVisible())) await page.getByRole('button', { name: /登录账号/ }).first().click({ timeout: 2000 })
        await expect(holder).toContainText('加载失败', { timeout: 1500 })
      }).toPass({ timeout: 15000 })

      down = false
      await holder.getByRole('button', { name: '刷新重试' }).click()
      await expect(holder).toHaveCount(0)
      await expect(page.getByTestId('lv-card-grid').locator('[data-id]').first()).toBeVisible({ timeout: 15000 })
      await clickLogin(page)
      await expect(page.locator('#authEmailInput')).toBeVisible({ timeout: 10000 })
    })
  })
})
