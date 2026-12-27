import { test, expect } from '@playwright/test'
import { createCloudBaseBackend } from './helpers/cloudbaseMock'
import { card, createBookmark, isProd, liveTitles, newDevice, syncNow } from './helpers/cloudbaseDevice'

const minutes = Number(process.env.LV_SOAK_MINUTES || 0)
test('弱网长测：双端交替离线写入、重连与拉取', async ({ browser }) => {
  test.skip(!minutes, '手动指定 LV_SOAK_MINUTES')
  expect(isProd).toBe(true)
  expect(Number.isFinite(minutes) && minutes > 0 && minutes <= 1440).toBe(true)
  test.setTimeout(minutes * 60000 + 180000)
  const backend = createCloudBaseBackend()
  const devices = [await newDevice(browser, backend, 'A'), await newDevice(browser, backend, 'B')]
  let requests = 0
  let drops = 0
  let offline = -1
  const titles: string[] = []
  try {
    for (const [i, d] of devices.entries()) {
      await d.context.route(u => u.hostname.endsWith('tcloudbasegateway.com'), async route => {
        if (offline === i) return route.abort('internetdisconnected')
        const n = ++requests
        await new Promise(resolve => setTimeout(resolve, 120 + n * 73 % 360))
        if (n % 47 === 0 && route.request().method() === 'GET') {
          drops++
          return route.abort('connectionreset')
        }
        return route.fallback()
      })
    }
    const end = Date.now() + minutes * 60000
    do {
      const n = titles.length
      const writer = devices[n % 2]
      const reader = devices[1 - n % 2]
      const title = '弱网-' + String(n).padStart(6, '0')
      offline = n % 2
      await writer.context.setOffline(true)
      await createBookmark(writer.page, title, 'https://soak.example.com/' + n)
      await writer.page.waitForTimeout(4500)
      expect(liveTitles(backend)).not.toContain(title)
      offline = -1
      await writer.context.setOffline(false)
      await expect(async () => {
        if (!liveTitles(backend).includes(title)) await syncNow(writer.page)
        await expect.poll(() => liveTitles(backend), { timeout: 12000 }).toContain(title)
      }).toPass({ timeout: 50000 })
      await expect(async () => {
        await syncNow(reader.page)
        await expect(card(reader.page, title)).toBeVisible({ timeout: 10000 })
      }).toPass({ timeout: 50000 })
      titles.push(title)
      expect(liveTitles(backend).filter(t => typeof t === 'string' && t.startsWith('弱网-')).sort()).toEqual(titles)
      for (const { page } of devices) await expect(page.getByTestId('lv-conflict-banner')).toHaveCount(0)
      console.log({ rounds: titles.length, requests, drops })
    } while (Date.now() < end)
    expect(requests).toBeGreaterThan(0)
  } finally {
    await Promise.all(devices.map(d => d.context.close()))
  }
})
