import { test, expect } from '@playwright/test'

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
    test.use({ serviceWorkers: 'block' })

    test('这时按的 Ctrl+K 不丢：下载完自动打开并可直接输入', async ({ page }) => {
      let release = () => {}
      const gate = new Promise<void>((r) => { release = r })
      await page.route('**/assets/CommandPalette-*.js', async (route) => { await gate; await route.continue() })
      await page.goto('/app')
      await expect(page.getByTestId('lv-card-grid').locator('[data-id]').first()).toBeVisible({ timeout: 15000 })
      await page.keyboard.press('Control+k')
      await expect(page.getByTestId('lv-cmd-input')).toHaveCount(0)
      await expect(page.getByText(/命令面板加载中|Loading the command palette/)).toBeVisible()

      release()
      const input = page.getByTestId('lv-cmd-input')
      await expect(input).toBeVisible({ timeout: 5000 })
      await expect(input).toBeFocused()
      // 挂载后由面板自己接管：再按一次即关闭，不会被两处监听各处理一遍
      await page.keyboard.press('Control+k')
      await expect(page.locator('.cmd-mask')).not.toHaveClass(/\bopen\b/)
    })
  })
})
