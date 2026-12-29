import { test, expect } from '@playwright/test'
import { createCloudBaseBackend } from './helpers/cloudbaseMock'
import { card, createBookmark, isProd, liveTitles, newDevice, syncNow, waitOfflineReady } from './helpers/cloudbaseDevice'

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
      await waitOfflineReady(d.page)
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
    // 分端采样，强制 GC 后比较。DOM 随新增书签正常增长，仅记录以供排查。
    const sessions = await Promise.all(devices.map(d => d.context.newCDPSession(d.page)))
    const samples: number[][] = []
    const sample = async () => {
      const stats = await Promise.all(sessions.map(async session => {
        await session.send('HeapProfiler.collectGarbage')
        const { usedSize } = await session.send('Runtime.getHeapUsage')
        return { heapMiB: Math.round(usedSize / 104857.6) / 10, ...await session.send('Memory.getDOMCounters') }
      }))
      samples.push(stats.map(p => p.heapMiB))
      console.log(JSON.stringify({ round: titles.length, stats }))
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
      if (titles.length % 5 === 0) await sample()
      console.log({ rounds: titles.length, requests, drops })
    } while (Date.now() < end)
    if (titles.length % 5 !== 0) await sample()
    if (samples.length >= 4) {
      for (const i of [0, 1]) {
        const delta = samples[samples.length - 1][i] - samples[0][i]
        // 长测每轮新建一条书签，给正常的常驻数据预留增长空间。
        expect(delta, '设备 ' + i + ' 回收后堆增长 MiB').toBeLessThan(16 + titles.length * 0.1)
      }
    }
    expect(requests).toBeGreaterThan(0)
  } finally {
    await Promise.all(devices.map(d => d.context.close()))
  }
})

test('固定数据量下的唤醒风暴不会堆积锁请求和监听器', async ({ browser }) => {
  test.skip(!isProd, '生产构建专测')
  test.setTimeout(120000)
  const backend = createCloudBaseBackend()
  const { context, page } = await newDevice(browser, backend)
  try {
    const session = await context.newCDPSession(page)
    const measure = async () => {
      await session.send('HeapProfiler.collectGarbage')
      const { usedSize } = await session.send('Runtime.getHeapUsage')
      return { heapMiB: usedSize / 1048576, ...await session.send('Memory.getDOMCounters') }
    }
    const burst = async () => {
      const waiting = await page.evaluate(async () => {
        const name = 'linkvault-sync'
        const pending = await navigator.locks.request(name, async () => {
          for (let n = 0; n < 50; n++) {
            window.dispatchEvent(new Event('online'))
            document.dispatchEvent(new Event('visibilitychange'))
          }
          return (await navigator.locks.query()).pending?.filter(lock => lock.name === name).length
        })
        // 穿过首轮与尾随同步两个锁屏障，不用固定延时猜测网络完成时间。
        for (let i = 0; i < 2; i++) {
          await navigator.locks.request(name, async () => {})
          await new Promise(resolve => setTimeout(resolve, 0))
        }
        return pending
      })
      expect(waiting).toBe(1)
    }
    await burst()
    const before = await measure()
    const titles = liveTitles(backend).sort()
    for (let i = 0; i < 15; i++) await burst()
    const after = await measure()
    console.log(JSON.stringify({ before, after }))
    expect(liveTitles(backend).sort()).toEqual(titles)
    expect(after.documents).toBeLessThanOrEqual(before.documents + 1)
    expect(after.jsEventListeners - before.jsEventListeners).toBeLessThan(10)
    expect(after.heapMiB - before.heapMiB).toBeLessThan(5)
  } finally {
    await context.close()
  }
})
