/**
 * 登录设备管理 E2E（仅生产构建，走真实 SDK）：退出其他设备、同时清除对方书签、未同步内容只隐藏、退出并清除本机。
 */
import { test, expect, type Page } from '@playwright/test'
import { CB_USER, createCloudBaseBackend, loginViaUi } from './helpers/cloudbaseMock'
import { card, createBookmark, findLive, grid, isProd, newDevice } from './helpers/cloudbaseDevice'

const URL = 'https://mine.example.com'

async function openAccount(page: Page) {
  await page.getByTestId('lv-btn-settings').click()
  await page.getByTestId('settings-tab-account').click()
  await expect(page.getByTestId('lv-device-row').first()).toBeVisible({ timeout: 15000 })
}

/** 模拟离开一分多钟后切回窗口（核对有一分钟间隔限制） */
const comeBack = (page: Page) => page.evaluate(() => {
  const at = Date.now() + 61_000
  Date.now = () => at
  window.dispatchEvent(new Event('focus'))
})

/** 在 page 上退出另一台设备 */
async function kickOther(page: Page, wipe: boolean) {
  await openAccount(page)
  await expect(page.getByTestId('lv-device-row')).toHaveCount(2)
  await page.getByTestId('lv-device-signout').click()
  await expect(page.getByTestId('lv-device-wipe')).toBeChecked()
  if (!wipe) await page.getByTestId('lv-device-wipe').uncheck()
  await page.getByTestId('lv-device-confirm').click()
  await expect(page.getByTestId('lv-device-row')).toHaveCount(1)
}

const signedOut = async (page: Page) => {
  await page.getByTestId('lv-btn-settings').click()
  await page.getByTestId('settings-tab-account').click()
  await expect(page.getByRole('button', { name: '登录 / 注册' })).toBeVisible({ timeout: 15000 })
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('lv-settings-drawer')).toBeHidden({ timeout: 10000 })
}

test.describe('登录设备管理（仅 prod 构建）', () => {
  test.skip(!isProd, 'CloudBase 真实 SDK 仅在生产形态；由 LV_E2E_PROD=1 覆盖')
  test.setTimeout(150000)

  test('退出并清除：对方切回窗口后退出登录，只剩初始示例；重新登录后恢复且不会再被清', async ({ browser }) => {
    const backend = createCloudBaseBackend(CB_USER)
    const a = await newDevice(browser, backend, 'A')
    const b = await newDevice(browser, backend, 'B')
    try {
      const samples = await grid(b.page).locator('[data-id]').count()
      expect(samples).toBeGreaterThan(0)
      await createBookmark(b.page, '我的私人书签', URL)
      await expect.poll(() => !!findLive(backend, '我的私人书签'), { timeout: 20000 }).toBe(true)
      // 推送成功后待同步标记才落盘清掉
      await b.page.waitForTimeout(3000)

      await kickOther(a.page, true)
      await expect(card(b.page, '我的私人书签')).toBeVisible()
      await comeBack(b.page)
      await expect(b.page.getByText('已退出登录，并清除了本机的书签')).toBeVisible({ timeout: 20000 })
      await expect(grid(b.page).locator('[data-id]')).toHaveCount(samples, { timeout: 15000 })
      await expect(card(b.page, '我的私人书签')).toHaveCount(0)
      await signedOut(b.page)
      expect(findLive(backend, '我的私人书签')).toBeTruthy()

      // 标记留了一段时间后重新登录：取消标记，数据回来
      for (const k of backend.wipes.keys()) backend.wipes.set(k, Date.now() - 3600_000)
      await loginViaUi(b.page)
      await expect(card(b.page, '我的私人书签')).toBeVisible({ timeout: 20000 })
      await expect.poll(() => backend.wipes.size, { timeout: 15000 }).toBe(0)
    } finally {
      await Promise.all([a.context.close(), b.context.close()])
    }
  })

  test('对方有没同步的内容：隐藏成 0 个书签，重新登录后恢复并上传', async ({ browser }) => {
    const backend = createCloudBaseBackend(CB_USER)
    const a = await newDevice(browser, backend, 'A')
    const b = await newDevice(browser, backend, 'B')
    try {
      // 只让 B 的书签上传失败，其余接口照常
      let blocked = true
      await b.context.route((u) => /\/rdb\/rest\/bookmarks/.test(u.pathname), (route) =>
        blocked && route.request().method() !== 'GET' && route.request().method() !== 'OPTIONS' ? route.abort() : route.fallback())
      await createBookmark(b.page, '还没上传', URL)
      await kickOther(a.page, true)
      await comeBack(b.page)
      await expect(b.page.getByText('本机有还没同步的内容，已隐藏', { exact: false })).toBeVisible({ timeout: 20000 })
      await expect(grid(b.page).locator('[data-id]')).toHaveCount(0)
      expect(findLive(backend, '还没上传')).toBeUndefined()

      blocked = false
      for (const k of backend.wipes.keys()) backend.wipes.set(k, Date.now() - 3600_000)
      await loginViaUi(b.page)
      await expect(card(b.page, '还没上传')).toBeVisible({ timeout: 30000 })
      await expect.poll(() => !!findLive(backend, '还没上传'), { timeout: 30000 }).toBe(true)
    } finally {
      await Promise.all([a.context.close(), b.context.close()])
    }
  })

  test('只退出不清除：对方退出登录，书签留在本机', async ({ browser }) => {
    const backend = createCloudBaseBackend(CB_USER)
    const a = await newDevice(browser, backend, 'A')
    const b = await newDevice(browser, backend, 'B')
    try {
      await createBookmark(b.page, '留在本机', URL)
      await kickOther(a.page, false)
      expect(backend.wipes.size).toBe(0)
      await comeBack(b.page)
      await expect(b.page.getByText('本机已在其他设备上被退出登录')).toBeVisible({ timeout: 20000 })
      await expect(card(b.page, '留在本机')).toBeVisible()
      await signedOut(b.page)
    } finally {
      await Promise.all([a.context.close(), b.context.close()])
    }
  })

  test('在本机选「退出并清除」：云端保留，其他设备不受影响', async ({ browser }) => {
    const backend = createCloudBaseBackend(CB_USER)
    const a = await newDevice(browser, backend, 'A')
    const b = await newDevice(browser, backend, 'B')
    try {
      await createBookmark(b.page, '公用电脑上加的', URL)
      await openAccount(b.page)
      await b.page.getByTestId('lv-signout-wipe').click()
      await b.page.locator('.modal-mask.open').getByRole('button', { name: /^(删除|确定|确认)$/ }).click()
      await expect(b.page.getByText('已退出登录，并清除了本机的书签')).toBeVisible({ timeout: 30000 })
      await expect(card(b.page, '公用电脑上加的')).toHaveCount(0)
      expect(findLive(backend, '公用电脑上加的')).toBeTruthy()
      await openAccount(a.page)
      await expect(a.page.getByTestId('lv-device-row')).toHaveCount(1)
    } finally {
      await Promise.all([a.context.close(), b.context.close()])
    }
  })
})
