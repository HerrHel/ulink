import { test, expect } from '@playwright/test'

// 手动对照：同一台机器、生产构建、冷缓存，禁用 SW 以单独衡量页面主动下载。
test.skip(!process.env.LV_E2E_PROD, '生产构建手机对照')
test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, serviceWorkers: 'block' })

test('弱网冷启动后操作书签与首次打开侧栏', async ({ page }) => {
  test.skip(!process.env.LV_MOBILE_BENCH, '手动降速对照')
  test.setTimeout(90000)
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: 4 })
  await cdp.send('Network.enable')
  await cdp.send('Network.emulateNetworkConditions', {
    offline: false, latency: 150, downloadThroughput: 320000, uploadThroughput: 100000,
  })
  await page.route('**/*', r => ['localhost', '127.0.0.1'].includes(new URL(r.request().url()).hostname) ? r.continue() : r.abort())
  await page.addInitScript(() => {
    const metrics = { ready: 0, blocked: 0 }
    Object.assign(window, { metrics })
    new PerformanceObserver(list => {
      for (const e of list.getEntries()) metrics.blocked += Math.max(0, e.duration - 50)
    }).observe({ type: 'longtask', buffered: true })
    const watcher = new MutationObserver(() => {
      if (document.querySelector('[data-testid="lv-card-grid"] [data-id]') && !document.querySelector('.boot')) {
        watcher.disconnect()
        requestAnimationFrame(() => { metrics.ready = Math.round(performance.now()) })
      }
    })
    watcher.observe(document, { childList: true, subtree: true })
  })
  await page.goto('/app', { waitUntil: 'commit' })
  await page.waitForFunction(() => (window as unknown as { metrics: { ready: number } }).metrics.ready > 0, null, { timeout: 40000 })
  await page.waitForTimeout(5500)
  const result = await page.evaluate(() => {
    const js = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).filter(r => /\.js($|\?)/.test(r.name))
    return { ...(window as unknown as { metrics: object }).metrics, scripts: js.length,
      bytes: js.reduce((n, r) => n + r.decodedBodySize, 0), files: js.map(r => r.name.split('/').pop()?.split('-')[0]) }
  })
  const { files, ...metrics } = result
  console.log('MOBILE', JSON.stringify(metrics))
  for (const name of ['DetailPanel', 'DeadLinksPopover', 'ActionSheet', 'BatchPopover']) expect(files).not.toContain(name)
  await expect(page.getByTestId('lv-search-input')).toBeEditable()
  await page.getByTestId('lv-search-input').fill('zzzz-unmatched')
  await expect(page.getByTestId('lv-card-grid').locator('[data-id]')).toHaveCount(0, { timeout: 15000 })
  await page.getByTestId('lv-search-input').fill('')
  await expect(page.getByTestId('lv-card-grid').locator('[data-id]').first()).toBeVisible()
  await page.locator('#btnToggleDetail').evaluate((el: HTMLElement) => el.click())
  await expect(page.locator('#detailPanel.open .chat-textarea')).toBeVisible({ timeout: 20000 })
})

test('手机首屏不挂载收起的侧栏，批量、速览、AI 按需打开，旋转后恢复桌面暂存栏', async ({ page }) => {
  test.setTimeout(60000)
  const chunks: string[] = []
  page.on('request', r => { if (r.resourceType() === 'script') chunks.push(new URL(r.url()).pathname) })
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  const menu = page.locator('.card-menu-btn').first()
  await expect(menu).toBeVisible({ timeout: 15000 })
  expect(chunks.filter(path => /\/(DetailPanel|EdgeStagingSidebar|CornerInspectorCard|PurchaseModal|HistoryPanel|TrashPanel)-/.test(path))).toEqual([])
  await menu.tap()
  await expect(page.locator('.corner-inspector-wrapper')).toBeVisible()
  await page.locator('.corner-inspector-backdrop').dispatchEvent('click')
  await expect(page.locator('.corner-inspector-wrapper')).toHaveCount(0)
  await page.locator('#btnBatchHeader').tap()
  const batch = page.locator('.batch-bar.show')
  await batch.locator('button').first().tap()
  const checked = page.locator('.batch-chk:checked')
  await expect(checked.first()).toBeAttached()
  await batch.locator('button').first().tap()
  await expect(checked).toHaveCount(0)
  await batch.locator('button').last().tap()
  await page.locator('#btnToggleDetail').evaluate((el: HTMLElement) => el.click())
  const input = page.locator('#detailPanel.open .chat-textarea')
  await expect(input).toBeVisible({ timeout: 15000 })
  await input.fill('保留草稿')
  await page.locator('#dpOverlay').dispatchEvent('click')
  await expect(input).toHaveCount(0)
  await page.locator('#btnToggleDetail').evaluate((el: HTMLElement) => el.click())
  await expect(input).toHaveValue('保留草稿')
  await page.setViewportSize({ width: 1200, height: 800 })
  await expect(page.locator('#edgeStagingSidebar')).toBeAttached()
})
