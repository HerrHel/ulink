/**
 * 单页「已登录」CloudBase 形态的 E2E 底座（dev 与 prod 两种 webServer 都能用）。
 *
 * 2026-11-29（Supabase 退役 P2-4，docs/SUPABASE_RETIREMENT.md）：取代 supabaseMock.installSupabaseMock。
 * 旧做法是往 localStorage 手工塞 Supabase 会话；CloudBase js-sdk 的会话格式不公开、手塞不稳，
 * 还会触发「本地数据归属已变更」整页重载。这里改为复用 cloudbase-*.spec.ts 已验证的路径：
 * 接上 cloudbaseMock 内存云端 → 经真实 UI 密码登录。
 *
 * 用法：
 *   const cb = await installCloudBaseSession(page)   // 在 page.goto 之前
 *   await gotoAppSignedIn(page, cb)                   // 代替 page.goto('/app')
 */
import { expect, type Page } from '@playwright/test'
import { attachCloudBase, createCloudBaseBackend, loginViaUi, type CbBackend } from './cloudbaseMock'

/** 给页面所在上下文接上一个全新的内存云端（零真实出站），返回后端句柄供断言 */
export async function installCloudBaseSession(page: Page): Promise<CbBackend> {
  const backend = createCloudBaseBackend()
  await attachCloudBase(page.context(), backend)
  return backend
}

/** 打开主应用并经真实 UI 登录；返回前确认登录弹窗已关、主网格已挂载 */
export async function gotoAppSignedIn(page: Page, backend: CbBackend, path = '/app'): Promise<void> {
  await page.goto(path)
  await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 15000 })
  await loginViaUi(page, backend.user.email)
  // loginViaUi 从设置抽屉进入登录，登录后抽屉仍开着；收起它，让各 spec 从干净的主界面开始
  await page.keyboard.press('Escape')
  await expect(page.getByTestId('lv-settings-drawer')).toBeHidden({ timeout: 5000 })
}
