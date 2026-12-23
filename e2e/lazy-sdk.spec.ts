/**
 * 云开发 SDK 懒加载（2026-12-22）：SDK 不在首屏；弱网下载不到时书签照常可用、页面不自动刷新，
 * 恢复后自动接回登录并把期间的改动同步上去。分包只在构建产物里存在，故只在 prod 模式跑。
 */
import { test, expect } from '@playwright/test'
import { createCloudBaseBackend } from './helpers/cloudbaseMock'
import { card, createBookmark, grid, isProd, newDevice } from './helpers/cloudbaseDevice'

test.skip(!isProd, '仅生产构建')
test.setTimeout(90000)
// SW 预缓存会替页面取分包，拦截不到；这里要模拟的是没有缓存的首访
test.use({ serviceWorkers: 'block' })

const SDK_CHUNK = /\/assets\/cloudbase[^/]*\.js/

test('首屏 HTML 不引用 SDK，且书签先于 SDK 出现', async ({ page }) => {
  const html = await (await page.request.get('/app')).text()
  expect(html).not.toMatch(/assets\/cloudbase/)

  // SDK 一直不返回，书签也必须能出来
  let requested = false
  await page.route(SDK_CHUNK, () => { requested = true })
  await page.goto('/app')
  await expect(grid(page).locator('[data-id]').first()).toBeVisible({ timeout: 15000 })
  await expect(page.locator('.boot')).toHaveCount(0)
  await expect.poll(() => requested).toBe(true)
  // 访客不该看到「正在恢复」
  await expect(page.getByTestId('rail-user-card')).toContainText(/登录账号|Sign in/)
})

test('已登录用户 SDK 下载失败：书签可用、不刷新页面，恢复后接回登录并同步', async ({ browser }) => {
  const backend = createCloudBaseBackend()
  const { context, page } = await newDevice(browser, backend)

  await page.route(SDK_CHUNK, (r) => r.abort())
  await page.reload()
  // 整页刷新会丢掉这个标记
  await page.evaluate(() => { (window as unknown as { __alive?: boolean }).__alive = true })
  const alive = () => page.evaluate(() => (window as unknown as { __alive?: boolean }).__alive === true)
  await expect(grid(page).locator('[data-id]').first()).toBeVisible({ timeout: 15000 })
  // 等内部重试（约 3.3 秒）全部用完
  await page.waitForTimeout(5000)
  const userCard = page.getByTestId('rail-user-card')
  await expect(userCard).toContainText('正在恢复登录…')
  if (process.env.LV_SHOT) await page.screenshot({ path: process.env.LV_SHOT })
  await createBookmark(page, 'SDK 缺席时新增', 'https://lazy-sdk.example.com')
  await expect(card(page, 'SDK 缺席时新增')).toBeVisible()
  expect(await alive()).toBe(true)
  const synced = () => backend.liveFor('bookmarks', backend.user.sub).some((b) => b.title === 'SDK 缺席时新增')
  expect(synced()).toBe(false)

  const reconnect = Date.now()
  await page.unroute(SDK_CHUNK)
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(synced, { timeout: 30000 }).toBe(true)
  const uploadMs = Date.now() - reconnect
  await expect(userCard).not.toContainText('正在恢复登录…')
  await test.info().attach('recovery', {
    body: JSON.stringify({ uploadMs, recoveredByMs: Date.now() - reconnect }), contentType: 'application/json',
  })
  expect(await alive()).toBe(true)
  await context.close()
})
