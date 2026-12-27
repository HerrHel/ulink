import { chromium, expect, test } from '@playwright/test'
import { card, renameBookmark, syncNow } from './helpers/cloudbaseDevice'

// 只连接本机转发的两个专用测试浏览器。两端事先同步同一条测试书签，网络由设备本身提供。
test('真机弱网：两端轮流改同一测试书签', async () => {
  const key = process.env.LV_REAL_SYNC
  test.skip(!key || !!process.env.CI, '仅手动运行，见 docs/RELIABILITY_DRILLS.md')
  test.info().annotations.push({ type: 'network', description: '设备自身网络，无模拟后端' })
  expect(key).toMatch(/^[A-Za-z0-9_-]{6,32}$/)
  const minutes = Number(process.env.LV_REAL_MINUTES || 30)
  expect(Number.isFinite(minutes) && minutes > 0 && minutes <= 1440).toBe(true)
  test.setTimeout(minutes * 60000 + 240000)
  const endpoints = [9222, 9223]
  const pages = await Promise.all(endpoints.map(async port => {
    const remote = await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 15000 })
    const tabs = remote.contexts().flatMap(c => c.pages()).filter(p => {
      const url = new URL(p.url())
      return url.origin === 'https://ulink.ren' && url.pathname === '/app'
    })
    expect(tabs.length).toBe(1)
    return tabs[0]
  }))
  const base = 'ULINK-SYNC-' + key
  let title = base + '-0'
  for (const page of pages) await expect(card(page, title)).toHaveCount(1)
  const end = Date.now() + minutes * 60000
  let round = 0
  do {
    const a = pages[round % 2]
    const b = pages[1 - round % 2]
    const next = base + '-' + (++round)
    const start = Date.now()
    await renameBookmark(a, title, next)
    await syncNow(a)
    await expect(async () => {
      await syncNow(b)
      await expect(card(b, next)).toBeVisible({ timeout: 12000 })
    }).toPass({ timeout: 120000, intervals: [5000] })
    for (const p of pages) {
      await expect(card(p, title)).toHaveCount(0)
      await expect(card(p, next)).toHaveCount(1)
      await expect(p.getByTestId('lv-conflict-banner')).toHaveCount(0)
    }
    console.log({ round, ms: Date.now() - start })
    title = next
    await a.waitForTimeout(15000)
  } while (Date.now() < end)
})
