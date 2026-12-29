import { expect, test } from '@playwright/test'
import { bookmarkRow, createCloudBaseBackend } from './helpers/cloudbaseMock'
import { card, grid, isProd, newDevice, renameBookmark, waitOfflineReady } from './helpers/cloudbaseDevice'

test.skip(!isProd || !process.env.LV_EVERYDAY, '手动生产构建对照')
for (const size of [12, 100, 500, 1000]) {
  test(`日常同步 ${size} 条，空轮、在线改名、离线改名再重连`, async ({ browser }) => {
    test.setTimeout(120000)
    const backend = createCloudBaseBackend()
    const old = Date.now() - 3600000
    // 首次登录会带入 12 条内置书签，按总数断言。
    for (let i = 0; i < size - 12; i++) {
      backend.seed('bookmarks', { ...bookmarkRow('item-' + i, '条目-' + i, 'https://example.invalid/' + i, old), order: i })
    }
    const { context, page } = await newDevice(browser, backend)
    try {
      await expect.poll(() => backend.live('bookmarks').length, { timeout: 30000 }).toBe(size)
      const visible = await grid(page).locator('[data-id]').evaluateAll(nodes => nodes.map(n => n.getAttribute('data-id')))
      const item = visible.map(id => backend.row('bookmarks', String(id))).find(row => row?.title)
      if (!item) throw Error('未找到首屏书签')
      const title = () => backend.row('bookmarks', String(item.id))?.title
      const drain = () => page.evaluate(() => navigator.locks.request('linkvault-sync', async () => {}))
      await drain()
      const metrics: Record<string, unknown> = { size }
      const sample = (stage: string, from: number, started: number) => {
        const requests = backend.requests.slice(from).filter(r =>
          ['sync_delta_v1', 'bookmarks', 'categories', 'sibling_groups', 'custom_attributes', 'deleted_item_graveyard'].includes(r.table))
        const writes = requests.filter(r => r.table !== 'sync_delta_v1' && ['PATCH', 'POST', 'DELETE'].includes(r.method)).length
        metrics[stage] = { ms: Date.now() - started, requests: requests.length, writes }
        if (stage === 'idle' && size === 12) expect(requests).toHaveLength(1)
        expect(writes).toBe(stage === 'idle' ? 0 : 1)
      }
      let from = backend.requests.length
      let started = Date.now()
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await expect.poll(() => backend.requests.slice(from).some(r => r.table === 'sync_delta_v1')).toBe(true)
      await drain()
      sample('idle', from, started)
      from = backend.requests.length
      await renameBookmark(page, String(item.title), '在线改名')
      started = Date.now()
      await expect.poll(title, { intervals: [100], timeout: 20000 }).toBe('在线改名')
      await drain()
      sample('edit', from, started)
      await waitOfflineReady(page)
      await context.setOffline(true)
      await renameBookmark(page, '在线改名', '离线改名')
      await page.waitForTimeout(4000)
      expect(title()).toBe('在线改名')
      from = backend.requests.length
      started = Date.now()
      await context.setOffline(false)
      await expect.poll(title, { intervals: [100], timeout: 20000 }).toBe('离线改名')
      await drain()
      sample('reconnect', from, started)
      expect(backend.live('bookmarks')).toHaveLength(size)
      await expect(page.getByTestId('lv-conflict-banner')).toHaveCount(0)
      console.log(JSON.stringify(metrics))
    } finally { await context.close() }
  })
}

test('两台前台设备不手动刷新即可同步普通改名', async ({ browser }) => {
  test.setTimeout(90000)
  const backend = createCloudBaseBackend()
  backend.seed('bookmarks', bookmarkRow('auto', '原始标题', 'https://example.org/', Date.now() - 3600000))
  const a = await newDevice(browser, backend)
  const b = await newDevice(browser, backend, 'B')
  try {
    await expect(card(b.page, '原始标题')).toBeVisible()
    await expect(card(a.page, '原始标题')).toBeVisible()
    const started = Date.now()
    await renameBookmark(a.page, '原始标题', '自动同步的新标题')
    await expect(card(b.page, '自动同步的新标题')).toBeVisible({ timeout: 28000 })
    console.log(JSON.stringify({ size: 'two-devices', ms: Date.now() - started }))
  } finally {
    await Promise.all([a.context.close(), b.context.close()])
  }
})
