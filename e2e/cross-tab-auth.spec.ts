/**
 * 多实例登录态对齐（2026-12-10）
 *
 * 扩展侧边栏（iframe 里的 /app）与网页标签页同时开着是常态。侧边栏里的第三方登录改在新标签页
 * 完成（GitHub / Google 授权页禁止被嵌入），登录结果要靠「另一个实例跟着变」回到侧边栏。
 * 实测这由认证 SDK 经共享存储完成（登录、同号重登无需重载；退出时另一边会重载一次），
 * 本用例守护该行为，防 SDK 升级或存储改动后悄悄失效。
 *
 * 用两个标签页代替「标签页 + 侧边栏」：两者共享同一份存储，机制相同。
 * 标签页 1 是普通网页（宽屏，在这里登录 / 退出）；标签页 2 用侧边栏宽度（400px），
 * 未登录时顶栏有「登录 / 注册」按钮，据此判定它的登录态。
 */
import { test, expect, type Page } from '@playwright/test'
import { installCloudBaseSession } from './helpers/cloudbaseSession'
import { loginViaUi } from './helpers/cloudbaseMock'
import { logoutViaUi } from './helpers/cloudbaseDevice'

test.use({ viewport: { width: 400, height: 800 } })
test.setTimeout(120000)

const loginBtn = (p: Page) => p.getByTestId('header-login-btn')

async function openApp(p: Page) {
  await p.goto('/app')
  await expect(p.getByTestId('lv-card-grid')).toBeAttached({ timeout: 20000 })
}

test('一个标签页登录 / 退出 / 再登录，另一个标签页（如扩展侧边栏）自动跟上', async ({ page }) => {
  const backend = await installCloudBaseSession(page)
  const tab1 = page
  await tab1.setViewportSize({ width: 1280, height: 800 })
  const tab2 = await page.context().newPage()
  await openApp(tab1)
  await openApp(tab2)
  await expect(loginBtn(tab2)).toBeVisible()

  // 1. 标签页 1 登录 → 标签页 2 跟着变成已登录
  await loginViaUi(tab1, backend.user.email)
  await tab1.keyboard.press('Escape')
  await expect(loginBtn(tab2)).toHaveCount(0, { timeout: 20000 })

  // 2. 标签页 1 主动退出 → 标签页 2 跟着退出
  await logoutViaUi(tab1)
  await expect(loginBtn(tab2)).toBeVisible({ timeout: 20000 })

  // 3. 同一账号重新登录（账号归属不变）→ 标签页 2 再次跟上
  await loginViaUi(tab1, backend.user.email)
  await tab1.keyboard.press('Escape')
  await expect(loginBtn(tab2)).toHaveCount(0, { timeout: 20000 })
})
