/**
 * 拖拽换位（真实鼠标拖放）：换位后刷新仍在；按名称等规则排序、或笔记置顶时笔记与书签互换，都不换位，只给提示。
 */
import { test, expect, type Page } from '@playwright/test'

test.use({ serviceWorkers: 'block', viewport: { width: 1400, height: 900 } })
test.setTimeout(60000)

const cards = (page: Page) => page.locator('#cardGrid .card[data-id]:not(.group-card)')
const ids = (page: Page) => cards(page).evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.id!))

async function open(page: Page, ui: Record<string, unknown>, withGroup = false) {
  await page.route('**/*', (r) => new URL(r.request().url()).hostname === 'localhost' ? r.continue() : r.abort())
  await page.addInitScript(({ ui, withGroup }) => {
    if (sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded', '1')
    localStorage.setItem('lv_locale', 'zh-CN')
    localStorage.setItem('lv_uiState', JSON.stringify(ui))
    localStorage.setItem('linkvault_v2', JSON.stringify({
      customAttributes: [], categories: [{ id: 'uncategorized', name: 'Local', order: 0 }],
      siblingGroups: withGroup ? [{ id: 'g0', name: '测试组', categoryId: 'uncategorized', icon: '', order: 0, isExpanded: true, attributes: {}, bookmarkIds: [], notes: '<p>一</p>', updatedAt: 1, useCount: 0 }] : [],
      bookmarks: ['b0', 'b1', 'b2', 'b3'].map((id, i) => ({
        id, title: '站点' + i, url: `https://s${i}.test/`, username: '', password: '', notes: '', icon: '',
        categoryId: 'uncategorized', parentId: null, order: i + 1, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1,
      })),
    }))
  }, { ui, withGroup })
  await page.goto('/app')
  await settled(page)
}

/** 等列表就位（冷启动时上手书签会稍后插入） */
async function settled(page: Page) {
  await expect(cards(page).nth(3)).toBeVisible({ timeout: 25000 })
  let last = ''
  await expect.poll(async () => {
    const now = (await ids(page)).join()
    const same = now === last
    last = now
    return same
  }, { intervals: [500] }).toBe(true)
}

async function drag(page: Page, from: string, to: string) {
  const a = (await page.locator(`.card[data-id="${from}"]`).boundingBox())!
  const b = (await page.locator(`.card[data-id="${to}"]`).boundingBox())!
  await page.mouse.move(a.x + a.width / 2, a.y + 15)
  await page.mouse.down()
  await page.mouse.move(b.x + b.width / 2, b.y + 15, { steps: 12 })
  await page.mouse.up()
}

test('手动排过序之后新增的书签：换位后刷新仍在', async ({ page }) => {
  await open(page, { sortMode: 'order', _customCardOrder: [{ t: 'b', id: 'b0' }, { t: 'b', id: 'b1' }] })
  const before = await ids(page)
  await drag(page, 'b0', 'b3')
  const swapped = before.map((id) => id === 'b0' ? 'b3' : id === 'b3' ? 'b0' : id)
  await expect.poll(() => ids(page)).toEqual(swapped)
  await page.waitForTimeout(1000) // 等防抖落盘
  await page.reload()
  await settled(page)
  expect(await ids(page)).toEqual(swapped)
})

test('按名称排序：不换位，提示切到自定义排序', async ({ page }) => {
  await open(page, { sortMode: 'title' })
  const before = await ids(page)
  await drag(page, 'b0', 'b2')
  await expect(page.getByText('当前不是自定义排序')).toBeVisible()
  expect(await ids(page)).toEqual(before)
})

for (const groupsOnTop of [true, false]) {
  test(`书签拖到笔记标题上：笔记置顶${groupsOnTop ? '开启时不换位并提示' : '关闭时正常换位'}`, async ({ page }) => {
    await open(page, { sortMode: 'order', sortDir: 'asc', groupsOnTop }, true)
    const all = () => page.locator('#cardGrid .card').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.id || (e as HTMLElement).dataset.groupId!))
    const before = await all()
    const a = (await page.locator('.card[data-id="b2"]').boundingBox())!
    const b = (await page.locator('.group-card[data-group-id="g0"] .group-card-head').boundingBox())!
    await page.mouse.move(a.x + a.width / 2, a.y + 15)
    await page.mouse.down()
    await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2, { steps: 12 })
    await page.mouse.up()
    if (groupsOnTop) {
      await expect(page.getByText('已开启笔记置顶')).toBeVisible()
      expect(await all()).toEqual(before)
    } else {
      await expect.poll(all).toEqual(before.map((id) => id === 'b2' ? 'g0' : id === 'g0' ? 'b2' : id))
    }
  })
}
