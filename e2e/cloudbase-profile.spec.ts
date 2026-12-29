/**
 * 昵称 / 头像跨设备更新 E2E（仅生产构建 = 线上 CloudBase 形态，走真实 SDK 的资料接口与本机缓存）。
 * 旧缺陷：一台设备改了昵称，已登录的其他设备要退出重登才更新。
 */
import { test, expect, type Page } from '@playwright/test'
import { CB_USER, createCloudBaseBackend } from './helpers/cloudbaseMock'
import { grid, isProd, newDevice } from './helpers/cloudbaseDevice'

const nameOf = (page: Page) => page.locator('.rail-user-title')
const avatarOf = (page: Page) => page.locator('.rail-user-emoji')

async function saveProfile(page: Page, nickname: string) {
  await page.getByTestId('lv-btn-settings').click()
  await page.getByTestId('settings-tab-account').click()
  await page.locator('.sp-edit-profile-btn').click()
  const box = page.locator('.sp-profile-edit-box')
  await box.locator('.up-input').fill(nickname)
  const emoji = box.locator('.up-emoji-btn').nth(1)
  const picked = (await emoji.innerText()).trim()
  await emoji.click()
  await box.getByRole('button', { name: '保存' }).click()
  await expect(box).toHaveCount(0)
  await page.keyboard.press('Escape')
  return picked
}

/** 模拟离开一分多钟后切回窗口（核对有一分钟间隔限制） */
const comeBack = (page: Page) => page.evaluate(() => {
  const at = Date.now() + 61_000
  Date.now = () => at
  window.dispatchEvent(new Event('focus'))
})

test.describe('昵称 / 头像跨设备更新（仅 prod 构建）', () => {
  test.skip(!isProd, 'CloudBase 真实 SDK 仅在生产形态；由 LV_E2E_PROD=1 覆盖')
  test.setTimeout(120000)

  test('A 改昵称和头像：B 切回窗口就更新，刷新后仍是新的；B 再改，A 刷新后更新', async ({ browser }) => {
    const backend = createCloudBaseBackend(CB_USER)
    const a = await newDevice(browser, backend, 'A')
    const b = await newDevice(browser, backend, 'B')
    try {
      const picked = await saveProfile(a.page, '甲改的名')
      await expect(nameOf(a.page)).toHaveText('甲改的名')
      await expect(nameOf(b.page)).not.toHaveText('甲改的名')

      await comeBack(b.page)
      await expect(nameOf(b.page)).toHaveText('甲改的名')
      await expect(avatarOf(b.page)).toHaveText(picked)
      await b.page.reload()
      await expect(grid(b.page)).toBeAttached({ timeout: 20000 })
      await expect(nameOf(b.page)).toHaveText('甲改的名', { timeout: 20000 })

      await saveProfile(b.page, '乙改的名')
      await a.page.reload()
      await expect(nameOf(a.page)).toHaveText('乙改的名', { timeout: 20000 })
    } finally {
      await Promise.all([a.context.close(), b.context.close()])
    }
  })
})
