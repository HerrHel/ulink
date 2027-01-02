/** 信箱：未读圆点 → 直接展开唯一未读的回信 → 返回列表 → 写信带上账号；返回键与 Esc 先回列表再关 */
import { test, expect } from '@playwright/test'
import { gotoAppSignedIn, installCloudBaseSession } from './helpers/cloudbaseSession'

const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
const SHOT = process.env.LV_SHOT_DIR

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('lv_setup_done', '1')
    localStorage.setItem('lv_locale', 'zh-CN')
  })
  await page.route('**/send-feedback*', (r) => r.fulfill({
    headers: cors, json: r.request().method() === 'POST' ? { ok: true, canReply: true, images: 2 } : { pow: { challenge: 'c', difficulty: 1, exp: 0, jti: 'j', signature: 's' } },
  }))
})

test('登录用户看到回信圆点，打开后消失；写反馈时带上登录令牌', async ({ page }) => {
  const cb = await installCloudBaseSession(page)
  const reply = { id: '00000000-0000-4000-8000-000000000001', message: '手机上长按分组没有反应，换了浏览器也一样', sent_at: '2026-12-30T02:00:00Z', reply: '已经修好了，刷新页面就能用。\n谢谢你告诉我们。', replied_at: '2027-01-02T03:00:00.123456+00:00', unread: true }
  const marked: unknown[] = []
  await page.route('**/rpc/my_feedback_replies*', (r) => r.fulfill({ headers: cors, json: [{ ...reply, unread: !marked.length }] }))
  await page.route('**/rpc/mark_my_replies_read*', (r) => {
    if (r.request().method() === 'POST') marked.push(r.request().postDataJSON())
    return r.fulfill({ headers: cors, json: null })
  })
  await gotoAppSignedIn(page, cb)
  await expect(page.getByTestId('rail-unread-dot')).toBeVisible({ timeout: 10000 })
  if (SHOT) await page.screenshot({ path: `${SHOT}/1-nav.png` })

  await page.getByTestId('rail-feedback-btn').click()
  const box = page.getByTestId('lv-messages')
  await expect(box.locator('[data-kind="reply"]')).toContainText('已经修好了')
  await expect(box).toContainText('手机上长按分组没有反应')
  await expect.poll(() => marked[0]).toEqual({ p_ids: [reply.id], p_until: reply.replied_at })
  await expect(page.getByTestId('rail-unread-dot')).toHaveCount(0)
  if (SHOT) {
    await page.waitForTimeout(400)
    await page.screenshot({ path: `${SHOT}/2-messages.png` })
    await page.evaluate(() => document.documentElement.setAttribute('data-theme', 'dark'))
    await page.waitForTimeout(300)
    await page.screenshot({ path: `${SHOT}/3-dark.png` })
    await page.evaluate(() => document.documentElement.removeAttribute('data-theme'))
  }
  await page.getByTestId('lv-messages-back').click()
  const first = box.locator('.msg-row').first()
  await expect(first).toHaveAttribute('data-kind', 'reply')
  await expect(first).toBeFocused()
  await expect(box.locator('.msg-dot')).toHaveCount(0)
  await expect(box.locator('.msg-row[data-kind="update"]').first()).toBeVisible()
  if (SHOT) { await page.mouse.move(5, 5); await page.waitForTimeout(400); await page.screenshot({ path: `${SHOT}/2b-list.png` }) }

  await page.getByTestId('lv-messages-write').click()
  await expect(box).toBeHidden()
  await expect(page.locator('.sp-feedback-hint')).toContainText('会记下你的账号')
  // 真实压缩：一张超过 300KB 的图要压到服务端收得下
  const big = await page.evaluate(() => {
    const c = document.createElement('canvas')
    c.width = c.height = 2400
    const g = c.getContext('2d')!
    const d = g.createImageData(2400, 2400)
    for (let i = 0; i < d.data.length; i++) d.data[i] = i % 4 === 3 ? 255 : (Math.random() * 90) + (i / d.data.length) * 150
    g.putImageData(d, 0, 0)
    return c.toDataURL('image/png').split(',')[1]
  })
  expect(big.length).toBeGreaterThan(1_000_000)
  await page.getByTestId('feedback-file').setInputFiles([
    { name: 'big.png', mimeType: 'image/png', buffer: Buffer.from(big, 'base64') },
    { name: 'page.png', mimeType: 'image/png', buffer: await page.screenshot() },
  ])
  await expect(page.locator('.sp-feedback-shot img')).toHaveCount(2)
  await expect.poll(() => page.locator('.sp-feedback-shot img').evaluateAll((l) => l.every((i) => (i as HTMLImageElement).naturalWidth > 0))).toBe(true)
  if (SHOT) { await page.waitForTimeout(400); await page.screenshot({ path: `${SHOT}/4-feedback.png` }) }
  await page.locator('.sp-feedback-text').fill('这是一条测试反馈')
  const [req] = await Promise.all([
    page.waitForRequest((r) => r.url().includes('/send-feedback') && r.method() === 'POST'),
    page.locator('.sp-feedback-foot .btn-primary').click(),
  ])
  expect(req.headers()['authorization']).toMatch(/^Bearer .+/)
  const sent = (req.postDataJSON().images as string[]).map((s) => Buffer.from(s, 'base64'))
  expect(sent).toHaveLength(2)
  for (const b of sent) {
    expect(b.length).toBeLessThanOrEqual(300 * 1024)
    expect(b.toString('hex', 0, 3)).toBe('ffd8ff')
  }
  await expect(page.getByText('提交成功，回信会出现在「信箱」里')).toBeVisible()
})

test('没登录也能看版本更新，不查回信；返回键和 Esc 都能关', async ({ page }) => {
  let asked = 0
  await page.route('**/rpc/my_feedback_replies*', (r) => { asked++; return r.fulfill({ headers: cors, json: [] }) })
  await page.setViewportSize({ width: 390, height: 844 })
  await page.goto('/app')
  await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 15000 })
  const box = page.getByTestId('lv-messages')
  const open = async () => {
    await page.locator('#hamburgerBtn').click()
    await page.getByTestId('rail-feedback-btn').click()
    await expect(box.locator('[data-kind="update"]').first()).toBeVisible()
  }
  await open()
  if (SHOT) { await page.waitForTimeout(400); await page.screenshot({ path: `${SHOT}/5-mobile.png` }) }
  const row = box.locator('.msg-row').first()
  for (const back of [() => page.goBack(), () => page.keyboard.press('Escape')]) {
    await row.click()
    await expect(box.locator('.msg-points li').first()).toBeVisible()
    if (SHOT) { await page.waitForTimeout(400); await page.screenshot({ path: `${SHOT}/6-mobile-update.png` }) }
    await back()
    await expect(row).toBeVisible()
    await back()
    await expect(box).toBeHidden()
    await open()
  }
  expect(asked).toBe(0)
})
