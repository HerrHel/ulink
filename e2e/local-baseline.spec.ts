import { test, expect } from '@playwright/test'
import { createBookmark, grid, isProd } from './helpers/cloudbaseDevice'

// 耗时只有生产构建才有意义，拦截规则也按构建后的分包名写
test.skip(!isProd, '仅生产构建')

// 仅使用隔离浏览器和合成数据，耗时只报告。
test.use({ serviceWorkers: 'block' })
for (const size of [0, 1000, 10000]) {
  test('启动、搜索与本地保存 ' + size, async ({ page }, info) => {
    test.setTimeout(90000)
    await page.route('**/*', route => {
      const url = new URL(route.request().url())
      return ['localhost', '127.0.0.1'].includes(url.hostname) && !/\/assets\/cloudbase.*js/.test(url.pathname)
        ? route.continue() : route.abort()
    })
    await page.addInitScript(n => {
      if (sessionStorage.getItem('seeded')) return
      sessionStorage.setItem('seeded', '1')
      localStorage.setItem('linkvault_v2', JSON.stringify({
        siblingGroups: [], customAttributes: [], categories: [{ id: 'uncategorized', name: 'Local', order: 0 }],
        bookmarks: Array.from({ length: n }, (_, i) => ({
          id: 'b' + i, title: i === n - 1 ? 'NeedleProbe' : 'Sample' + i,
          url: 'https://sample.test/' + i, username: '', password: '', notes: '', icon: '',
          categoryId: 'uncategorized', parentId: null, order: i, useCount: 0,
          attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1,
        })),
      }))
    }, size)
    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    const clock = () => page.evaluate(() => Math.round(performance.now()))
    const search = page.getByTestId('lv-search-input')
    await expect(search).toBeEditable({ timeout: 20000 })
    if (size) await grid(page).locator('[data-id]').first().click({ trial: true })
    const ready = await clock()
    const query = async (title: string) => {
      const start = await clock()
      await search.fill(title)
      await expect(grid(page)).toContainText(title, { timeout: 15000 })
      await expect(grid(page)).not.toContainText('Sample0')
      return (await clock()) - start
    }
    const searchMs = size ? await query('NeedleProbe') : null
    await search.clear()
    await search.blur()
    await page.evaluate(() => {
      const put = IDBObjectStore.prototype.put
      IDBObjectStore.prototype.put = function (value, ...args) {
        if (value?.key === 'linkvault_v2' && value.value?.bookmarks?.some((b: {title: string}) => b.title === 'SavedProbe')) {
          this.transaction.addEventListener('complete', () => performance.mark('local-commit'), { once: true })
        }
        return put.call(this, value, ...args)
      }
      document.addEventListener('click', e => {
        if ((e.target as Element).closest('[data-testid="lv-bm-save"]')) performance.mark('local-click')
      }, true)
    })
    await createBookmark(page, 'SavedProbe', 'https://saved.test/')
    await page.waitForFunction(() => performance.getEntriesByName('local-commit').length > 0)
    const saveMs = await page.evaluate(() => Math.round(performance.measure('save', 'local-click', 'local-commit').duration))
    await page.reload({ waitUntil: 'domcontentloaded' })
    await query('SavedProbe')
    const result = JSON.stringify({ size, ready, searchMs, saveMs })
    console.log(result)
    await info.attach('local-baseline', { body: result, contentType: 'application/json' })
  })
}
