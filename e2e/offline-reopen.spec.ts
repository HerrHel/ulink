import { createServer, get } from 'node:http'
import { test, expect } from '@playwright/test'
import { card, createBookmark, grid, isProd, openCtx, waitOfflineReady } from './helpers/cloudbaseDevice'

test('已缓存的应用断网重开后可以新增、刷新和搜索', async ({ page, context }, info) => {
  test.skip(!isProd, '需要生产构建的 Service Worker')
  test.setTimeout(90000)
  await context.route('**/*', route => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname)
    ? route.continue() : route.abort())
  const entryFetched = page.waitForEvent('requestfinished', {
    predicate: r => new URL(r.url()).pathname === '/app' && !r.isNavigationRequest(), timeout: 60000,
  })
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  await waitOfflineReady(page)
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

for (const fault of ['断流', '错误页面']) test(`首次补缓存遇到${fault}后自动补齐，断网可重开`, async ({ page, context }) => {
  test.skip(!isProd, '需要生产构建的 Service Worker')
  test.setTimeout(60000)
  // SW 已接管的请求不会经过 Playwright route，直接在当前页面中断第一次入口 fetch。
  await page.addInitScript(mode => {
    const fetchEntry = window.fetch.bind(window)
    let attempts = 0
    window.fetch = (input, init) => {
      if (input === '/app' && init?.cache === 'no-cache') {
        Object.assign(window, { entryAttempts: ++attempts })
        if (attempts === 1 && mode === '错误页面') return Promise.resolve(new Response('<html>portal</html>', { headers: { 'content-type': 'text/html' } }))
        if (attempts === 1) return Promise.reject(new TypeError('connection lost'))
      }
      return fetchEntry(input, init)
    }
  }, fault)
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  await waitOfflineReady(page)
  await expect.poll(() => page.evaluate(async () => {
    const cache = await caches.open('pages-cache')
    return !!(await cache.match(location.href))
  }), { timeout: 15000 }).toBe(true)
  expect(await page.evaluate(() => (window as unknown as { entryAttempts: number }).entryAttempts)).toBe(2)
  await context.setOffline(true)
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(grid(page).locator('[data-id]').first()).toBeVisible({ timeout: 15000 })
})

test.describe('离线缓存没装好就断网', () => {
  // 拦住 Service Worker，等同首次打开还没装完；此时没下载过的弹窗确实拿不到
  test.use({ serviceWorkers: 'block', locale: 'zh-CN' })

  test('弹窗打不开时给提示，联网后不刷新页面就能打开', async ({ page, context }) => {
    test.skip(!isProd, '开发服务器没有拆出来的弹窗分包')
    test.setTimeout(60000)
    await context.route('**/*', route => ['localhost', '127.0.0.1'].includes(new URL(route.request().url()).hostname)
      ? route.continue() : route.abort())
    await page.goto('/app')
    await expect(grid(page).locator('[data-id]').first()).toBeVisible({ timeout: 15000 })
    // 右键菜单等常驻组件随首屏之后加载，等网络静下来再断网
    await page.waitForLoadState('networkidle')
    await page.evaluate(() => { Object.assign(window, { samePage: true }) })

    await context.setOffline(true)
    const modal = page.getByTestId('lv-bm-modal')
    const tip = page.locator('#toasts .toast', { hasText: '当前离线，暂时打不开' })
    await page.keyboard.press('Control+n')
    await expect(tip).toHaveCount(1, { timeout: 5000 })
    await expect(modal).toHaveCount(0)
    // 打开状态已收起：别的入口照样有反应，也照样提示
    const title = (await grid(page).locator('[data-id] .card-name').first().innerText()).trim()
    await (await openCtx(page, title)).locator('[data-action="edit"]').click()
    await expect(tip).toHaveCount(2, { timeout: 5000 })

    await context.setOffline(false)
    // 不会自己弹出来
    await page.waitForTimeout(1500)
    await expect(modal).toHaveCount(0)
    await createBookmark(page, 'OnlineAgainProbe', 'https://online-again.test/')
    // 智能预填等后续加载也不得触发整页刷新
    await page.waitForTimeout(1500)
    expect(await page.evaluate(() => (window as unknown as { samePage?: boolean }).samePage)).toBe(true)
  })
})

test('弱网刷新时先用已验证入口，网络恢复后更新页面缓存', async ({ page, baseURL }) => {
  test.skip(!isProd, '需要生产构建的 Service Worker')
  test.setTimeout(60000)
  // 浏览器的 navigation preload 不经过 Playwright route。在本地预览服务器前拦住 HTML 响应。
  const upstream = new URL(baseURL!)
  let delayed = false
  let release!: () => void
  const hold = new Promise<void>(done => { release = done })
  let pending = 0
  const server = createServer(async (req, res) => {
    const slow = delayed && req.url === '/app'
    if (slow) {
      pending++
      await hold
    }
    get({ hostname: upstream.hostname, port: upstream.port, path: req.url }, response => {
      if (slow) res.setHeader('X-Test-Recovered', '1')
      res.writeHead(response.statusCode ?? 502, response.headers)
      response.pipe(res)
    }).on('error', () => { res.destroy() })
  })
  await new Promise<void>(done => server.listen(0, '127.0.0.1', done))
  try {
    const port = (server.address() as import('node:net').AddressInfo).port
    await page.goto('http://127.0.0.1:' + port + '/app', { waitUntil: 'domcontentloaded' })
    await waitOfflineReady(page)
    await page.waitForFunction(async () => !!await (await caches.open('pages-cache')).match(location.href))
    delayed = true
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 8500 })
    await expect(grid(page).locator('[data-id]').first()).toBeVisible()
    expect(pending).toBe(1)
    release()
    await page.waitForFunction(async () =>
      (await (await caches.open('pages-cache')).match(location.href))?.headers.get('X-Test-Recovered') === '1',
    null, { timeout: 7000 })
  } finally {
    release()
    server.close()
    server.closeAllConnections()
  }
})
