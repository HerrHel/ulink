import { test, expect } from '@playwright/test'
import { card, createBookmark, grid, isProd } from './helpers/cloudbaseDevice'

test('已缓存的应用断网重开后可以新增、刷新和搜索', async ({ page, context }, info) => {
  test.skip(!isProd, '需要生产构建的 Service Worker')
  test.setTimeout(90000)
  await context.route('**/*', route => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname)
    ? route.continue() : route.abort())
  const entryFetched = page.waitForEvent('requestfinished', {
    predicate: r => new URL(r.url()).pathname === '/app' && !r.isNavigationRequest(), timeout: 60000,
  })
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30000 })
  // 首装无需在线刷新，等待入口缓存完成即可断网。
  await expect(grid(page)).toBeAttached()
  await page.waitForFunction(async () => !!await (await caches.open('pages-cache')).match(location.href))
  // 补缓存的 /app 请求未结束就断网，紧接着的刷新会失败（localhost 上稳定复现）。
  await entryFetched
  await context.setOffline(true)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page.getByTestId('lv-search-input')).toBeEditable({ timeout: 15000 })
  const offlineReadyMs = await page.evaluate(() => Math.round(performance.now()))
  const note = page.locator('.group-tiptap[contenteditable="true"]').first()
  await note.click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('OfflineNoteProbe')
  // 离开编辑区后再用全局 Ctrl+N，输入框内该快捷键会被忽略。
  await note.blur()
  await page.waitForFunction(() => localStorage.getItem('linkvault_v2')?.includes('OfflineNoteProbe'))
  const title = '设计模式 OfflineReopenProbe'
  await createBookmark(page, title, 'https://offline-reopen.test/')
  await page.waitForFunction(t => localStorage.getItem('linkvault_v2')?.includes(t), title)
  // 只移除该合成库的缓存副本，强制从 IndexedDB 恢复。
  await page.evaluate(() => localStorage.removeItem('linkvault_v2'))
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(page.locator('.group-tiptap[contenteditable="true"]').filter({ hasText: 'OfflineNoteProbe' })).toBeVisible()
  await page.getByTestId('lv-search-input').fill(title)
  await expect(card(page, title)).toHaveCount(1)
  await expect(card(page, title)).toBeVisible()
  await page.getByTestId('lv-search-input').fill('shejimoshi')
  await expect(card(page, title).locator('.card-name mark').first()).toBeVisible()
  await info.attach('offline-ready', { body: JSON.stringify({ offlineReadyMs }), contentType: 'application/json' })
})

test('首次补缓存遇到临时故障后自动补齐，断网可重开', async ({ page, context }) => {
  test.skip(!isProd, '需要生产构建的 Service Worker')
  test.setTimeout(60000)
  // SW 已接管的请求不会经过 Playwright route，直接在当前页面中断第一次入口 fetch。
  await page.addInitScript(() => {
    const fetchEntry = window.fetch.bind(window)
    let attempts = 0
    window.fetch = (input, init) => {
      if (input === '/app' && init?.cache === 'no-cache') {
        Object.assign(window, { entryAttempts: ++attempts })
        if (attempts === 1) return Promise.reject(new TypeError('connection lost'))
      }
      return fetchEntry(input, init)
    }
  })
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(() => !!navigator.serviceWorker.controller, null, { timeout: 30000 })
  await expect.poll(() => page.evaluate(async () => {
    const cache = await caches.open('pages-cache')
    return !!(await cache.match(location.href))
  }), { timeout: 15000 }).toBe(true)
  expect(await page.evaluate(() => (window as unknown as { entryAttempts: number }).entryAttempts)).toBe(2)
  await context.setOffline(true)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(grid(page).locator('[data-id]').first()).toBeVisible({ timeout: 15000 })
})
