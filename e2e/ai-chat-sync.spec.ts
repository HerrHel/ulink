/**
 * AI 对话主干 + 个人记忆跨端同步 E2E（双设备独立浏览器上下文 + 共用内存 CloudBase 后端）
 */
import { test, expect } from '@playwright/test'
import { createCloudBaseBackend } from './helpers/cloudbaseMock'
import { newDevice, syncNow, type Device } from './helpers/cloudbaseDevice'

test.describe('AI 对话与个人记忆多端同步', () => {
  test.setTimeout(120000)

  let devices: Device[] = []
  test.afterEach(async () => {
    await Promise.all(devices.map((d) => d.context.close()))
    devices = []
  })

  test('设备 A 提问并记住偏好 → 云端裁剪去思考链 → 设备 B 登录后可见 → A 删除同步传播', async ({ browser }) => {
    const backend = createCloudBaseBackend()
    const a = await newDevice(browser, backend, 'A')
    devices.push(a)

    // Mock ai-chat SSE（含思考过程与正文回答）
    await a.page.route((u) => /\/(functions\/v1\/)?ai-chat$/.test(u.pathname), async (route) => {
      const events = [
        { choices: [{ delta: { reasoning_content: '内部冗长思考过程_DO_NOT_SYNC' } }] },
        { choices: [{ delta: { content: '已记住你的偏好：只推荐开源白板工具。' } }] },
      ]
      const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') + 'data: [DONE]\n\n'
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' },
        body,
      })
    })

    // 设备 A 打开右侧 AI 助手提问（含显式记忆句式）
    await a.page.locator('#btnToggleDetail').click()
    await expect(a.page.locator('.chat-textarea')).toBeVisible({ timeout: 5000 })
    await a.page.locator('.chat-textarea').fill('请记住：我只用开源白板工具')
    await a.page.locator('.chat-send-btn').click()
    await expect(a.page.locator('.chat-flow-text').last()).toContainText('已记住你的偏好：只推荐开源白板工具', { timeout: 10000 })

    // 触发同步并断言云端：对话与个人记忆已上云，且不含冗长思考链
    await syncNow(a.page)
    await expect.poll(() => backend.tables.get('ai_chat_sessions')?.size ?? 0, { timeout: 15000 }).toBeGreaterThan(0)
    await expect.poll(() => backend.tables.get('ai_user_profiles')?.size ?? 0, { timeout: 15000 }).toBeGreaterThan(0)

    const cloudDump = backend.dump()
    expect(cloudDump).toContain('我只用开源白板工具')
    expect(cloudDump).toContain('已记住你的偏好：只推荐开源白板工具')
    expect(cloudDump).not.toContain('内部冗长思考过程_DO_NOT_SYNC')

    // 设备 B（全新上下文）登录同账号，自动拉取会话与个人记忆
    const b = await newDevice(browser, backend, 'B')
    devices.push(b)
    await b.page.locator('#btnToggleDetail').click()
    await expect(b.page.locator('.chat-flow-text').last()).toContainText('已记住你的偏好：只推荐开源白板工具', { timeout: 15000 })

    // 设备 B 打开设置 → AI → 偏好设置，可见从 A 同步过来的个人记忆
    await b.page.getByTestId('lv-btn-settings').click()
    const drawer = b.page.getByTestId('lv-settings-drawer')
    await expect(drawer).toBeVisible({ timeout: 5000 })
    await b.page.getByTestId('settings-tab-ai').click()
    await expect(b.page.getByTestId('lv-ai-cloud-sync-toggle')).toBeVisible()
    await b.page.getByTestId('lv-ai-habits-toggle').click()
    await expect(drawer.getByTestId('lv-ai-manual-item').first()).toContainText('我只用开源白板工具')
    await b.page.keyboard.press('Escape')
    await expect(drawer).toBeHidden({ timeout: 5000 })

    // 设备 A 删除该会话并同步 → 设备 B 同步后该会话亦从 B 消失
    await a.page.locator('.chat-session-dropdown-btn').click()
    // 等弹层完成入场再定位鼠标，否则移动中的菜单会丢失 hover，删除按钮随之隐藏。
    await a.page.locator('.session-dropdown-popover').evaluate(async menu => {
      await Promise.all(menu.getAnimations().map(animation => animation.finished))
    })
    await a.page.locator('.session-item').first().hover()
    await expect(a.page.locator('.session-item-del').first()).toBeVisible({ timeout: 5000 })
    await a.page.locator('.session-item-del').first().click()
    await syncNow(a.page)

    await expect.poll(() => {
      const rows = [...(backend.tables.get('ai_chat_sessions')?.values() ?? [])]
      return rows.filter((r) => r.deletedAt == null).length
    }, { timeout: 15000 }).toBe(0)

    await syncNow(b.page)
    await expect(b.page.locator('.chat-flow-text')).toHaveCount(0, { timeout: 15000 })
  })
})
