/**
 * 首屏自救（app.html 内联脚本，2026-12-23）：首屏脚本 / 样式下载中断时不能永远停在骨架。
 * 分包与内联脚本的 CSP 哈希只在构建产物里生效，故只在 prod 模式跑。
 */
import { test, expect, type Page } from '@playwright/test'
import { isProd } from './helpers/cloudbaseDevice'

test.skip(!isProd, '仅生产构建')
test.setTimeout(60000)
// SW 预缓存会替页面取文件，拦截不到；这里要模拟的是没有缓存的首访
test.use({ serviceWorkers: 'block', locale: 'zh-CN' })

const tip = (page: Page) => page.locator('#bootTip')
const cards = (page: Page) => page.getByTestId('lv-card-grid').locator('[data-id]')
const open = (page: Page) => page.goto('/app', { waitUntil: 'commit' })

test('重试连接无响应时主动中止，再次请求后打开', async ({ page }) => {
  const n = countLoads(page)
  let attempts = 0
  await page.route('**/assets/app-*.css', r => {
    if (++attempts === 1) return r.abort('connectionclosed')
    if (attempts === 2) return
    return r.continue()
  })
  await open(page)
  await expect.poll(() => n.loads, { timeout: 25000 }).toBe(2)
  await expect(cards(page).first()).toBeVisible({ timeout: 15000 })
  expect(attempts).toBeGreaterThanOrEqual(3)
})

test('资源拒绝访问时停止自动重试', async ({ page }) => {
  let attempts = 0
  await page.route('**/assets/app-*.css', r => {
    attempts++
    return r.fulfill({ status: 403 })
  })
  await open(page)
  await expect(tip(page).getByRole('button', { name: '重试' })).toBeVisible()
  expect(attempts).toBe(2)
})
/** 统计整页加载次数（首次打开也算一次） */
function countLoads(page: Page) {
  const n = { loads: 0 }
  page.on('request', (r) => { if (r.isNavigationRequest() && r.frame() === page.mainFrame()) n.loads++ })
  return n
}

for (const [name, pattern] of [['脚本', '**/assets/vue-vendor-*.js'], ['主样式表', '**/assets/app-*.css']] as const) {
  test(`首屏${name}中断几次后恢复：自动重试并打开，只刷新一次`, async ({ page }) => {
    const n = countLoads(page)
    const retried = new Set<string>()
    page.on('request', req => {
      const path = new URL(req.url()).pathname
      if (req.resourceType() === 'fetch' && path.startsWith('/assets/')) retried.add(path)
    })
    let fails = 3
    await page.route(pattern, (r) => (fails-- > 0 ? r.abort('connectionclosed') : r.continue()))
    await open(page)
    await expect(tip(page)).toContainText('正在重试')
    await expect.poll(() => n.loads, { timeout: 20000 }).toBe(2)
    // 入口和实际失败的模块可能都报告 error，其他文件不能跟着再下载一次。
    expect(retried.size).toBeGreaterThan(0)
    expect(retried.size).toBeLessThanOrEqual(2)
    expect([...retried].some(path => path.includes('/dexie-'))).toBe(false)
    await expect(cards(page).first()).toBeVisible({ timeout: 15000 })
    await expect(page.locator('.boot')).toHaveCount(0)
    await expect(tip(page)).toHaveCount(0)
    expect(n.loads).toBe(2)
    expect(await page.evaluate(() => sessionStorage.getItem('lv_boot_retry'))).toBeNull()
  })
}

test('一直下载不到：给出「重试」按钮而不是反复刷新；网络恢复后点一下即可打开', async ({ page }) => {
  const n = countLoads(page)
  let down = true
  await page.route('**/assets/vue-vendor-*.js', (r) => (down ? r.abort('connectionclosed') : r.continue()))
  await open(page)
  const retry = tip(page).getByRole('button', { name: '重试' })
  await expect(retry).toBeVisible({ timeout: 30000 })
  await expect(tip(page)).toContainText('加载失败')
  expect(n.loads).toBe(1)

  down = false
  await retry.click()
  await expect(cards(page).first()).toBeVisible({ timeout: 15000 })
  expect(n.loads).toBe(2)
})

test('文件能取到但页面仍起不来：自动刷新至多 2 次，不会无限循环', async ({ page }) => {
  const n = countLoads(page)
  // 只让模块请求失败，fetch 重取成功——模拟「刷新也救不了」
  await page.route('**/assets/vue-vendor-*.js', (r) => (r.request().resourceType() === 'fetch' ? r.continue() : r.abort()))
  await open(page)
  await expect(tip(page).getByRole('button', { name: '重试' })).toBeVisible({ timeout: 30000 })
  await page.waitForTimeout(1500)
  expect(n.loads).toBe(3)
})

test('首屏很慢但没断：15 秒后提示仍在加载，到了照常打开、不刷新', async ({ page }) => {
  const n = countLoads(page)
  await page.route('**/assets/vue-vendor-*.js', async (r) => { await new Promise((s) => setTimeout(s, 18000)); await r.continue() })
  await open(page)
  await expect(tip(page)).toContainText('网络较慢', { timeout: 17500 })
  await expect(cards(page).first()).toBeVisible({ timeout: 15000 })
  await expect(tip(page)).toHaveCount(0)
  expect(n.loads).toBe(1)
})
