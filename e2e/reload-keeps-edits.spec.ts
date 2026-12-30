/**
 * 保存后立刻刷新，编辑不能丢。
 *
 * 保存要等 IndexedDB 异步写完才算落库；机器忙或数据多时，用户完全可能抢在写完之前刷新。
 * 这里用另一条连接占住写锁，让「还没写完就刷新」必然发生，而不是靠碰运气。
 */
import { test, expect, type Page } from '@playwright/test'
import { card, createBookmark, grid, renameBookmark } from './helpers/cloudbaseDevice'

/** 占住主数据表的写锁直到页面卸载：此后的保存都排队等着，写不进去 */
async function blockWrites(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve, reject) => {
    const open = indexedDB.open('linkvault')
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const store = open.result.transaction('data', 'readwrite').objectStore('data')
      const spin = () => { store.count().onsuccess = () => { resolve(); spin() } }
      spin()
    }
  }))
}

const saved = (page: Page, text: string) =>
  expect.poll(() => page.evaluate(() => localStorage.getItem('linkvault_v2') ?? '')).toContain(text)

test('仅收到 pagehide 时也能在写锁释放前保留未落库的编辑', async ({ page }) => {
  await page.goto('/app')
  await expect(grid(page)).toBeAttached({ timeout: 15000 })
  await createBookmark(page, '离开页面前', 'https://pagehide.example.com/')
  await saved(page, '离开页面前')
  await blockWrites(page)
  await renameBookmark(page, '离开页面前', '离开页面后')
  const snapshot = await page.evaluate(() => {
    window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true }))
    return localStorage.getItem('lv_unsaved_v1')
  })
  expect(snapshot).toContain('离开页面后')
})

test('保存还没写完就刷新：改名和新建的书签都在，再刷新一次仍在', async ({ page }) => {
  await page.goto('/app')
  await expect(grid(page)).toBeAttached({ timeout: 15000 })
  await createBookmark(page, '刷新前原名', 'https://reload-edit.example.com/')
  await saved(page, '刷新前原名')

  await blockWrites(page)
  await renameBookmark(page, '刷新前原名', '刷新前改名')
  await createBookmark(page, '刷新前新建', 'https://reload-new.example.com/')
  await page.reload({ waitUntil: 'domcontentloaded' })
  await expect(card(page, '刷新前改名')).toBeVisible({ timeout: 15000 })
  await expect(card(page, '刷新前新建')).toBeVisible()

  // 找回后已写回数据库，不是只显示了一次
  await page.evaluate(() => localStorage.removeItem('linkvault_v2'))
  await page.goto('about:blank')
  await page.goto('/app')
  await expect(card(page, '刷新前改名')).toBeVisible({ timeout: 15000 })
  await expect(card(page, '刷新前新建')).toBeVisible()
})

for (const edit of [false, true]) {
  test(`旧标签页${edit ? '改了别的书签' : '什么都没改就关掉'}：不会盖掉另一个标签页刚保存的`, async ({ page, context }) => {
    await page.goto('/app')
    await expect(grid(page)).toBeAttached({ timeout: 15000 })
    await createBookmark(page, '标签页原名', 'https://tabs.example.com/')
    await createBookmark(page, '另一条', 'https://tabs-other.example.com/')
    await saved(page, '另一条')
    // 收不到「对方已保存」的通知（被浏览器冻结、正忙着同步时都会这样），内存一直停在原名
    const stale = await context.newPage()
    await stale.addInitScript(() => { Reflect.deleteProperty(window, 'BroadcastChannel') })
    await stale.goto('/app')
    await expect(card(stale, '标签页原名')).toBeVisible({ timeout: 15000 })

    await renameBookmark(page, '标签页原名', '标签页改名')
    await saved(page, '标签页改名')
    if (edit) {
      await renameBookmark(stale, '另一条', '旧页改名')
      await saved(stale, '旧页改名')
      // 保存时发现落后，自己也跟上对方的改动
      await expect(card(stale, '标签页改名')).toBeVisible({ timeout: 5000 })
    }
    await stale.close({ runBeforeUnload: true })
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(card(page, '标签页改名')).toBeVisible({ timeout: 15000 })
    if (edit) await expect(card(page, '旧页改名')).toBeVisible()
  })
}
