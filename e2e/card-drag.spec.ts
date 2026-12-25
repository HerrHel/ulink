/**
 * 站内卡片拖进笔记（真实鼠标拖放）
 *
 * 从图标上按下时，浏览器会把图标当图片单独拖起、附带图片文件，编辑器曾把它当外部图片上传，
 * 笔记里冒出一张大图标。这里核对：拖起的是整张卡片、不带图片内容，落下后只有卡片。
 */
import { test, expect, type Page } from '@playwright/test'

test.use({ serviceWorkers: 'block', viewport: { width: 1400, height: 900 } })

test.setTimeout(60000)

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64')
const body = (page: Page) => page.locator('.group-body[data-gid="g0"]')

test.beforeEach(async ({ page }) => {
  await page.route('**/*', (route) => {
    if (new URL(route.request().url()).hostname === 'localhost') return route.continue()
    return route.request().resourceType() === 'image'
      ? route.fulfill({ body: PNG, contentType: 'image/png', headers: { 'access-control-allow-origin': '*' } })
      : route.abort()
  })
  await page.addInitScript(() => {
    localStorage.setItem('lv_locale', 'zh-CN')
    if (sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded', '1')
    localStorage.setItem('linkvault_v2', JSON.stringify({
      customAttributes: [], categories: [{ id: 'uncategorized', name: 'Local', order: 0 }],
      siblingGroups: [{ id: 'g0', name: '测试组', categoryId: 'uncategorized', icon: '', order: 0, isExpanded: true, attributes: {}, bookmarkIds: [], notes: '<p>第一行</p><p>第二行</p>', updatedAt: 1, useCount: 0 }],
      bookmarks: ['b0', 'b1'].map((id, i) => ({
        id, title: '站点' + i, url: `https://s${i}.test/`, username: '', password: '', notes: '', icon: `https://img.test/${i}.png`,
        categoryId: 'uncategorized', parentId: null, order: i + 1, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1,
      })),
    }))
  })
  await page.goto('/app')
  await expect(body(page).locator('.ProseMirror')).toContainText('第二行', { timeout: 20000 })
})

async function dragFrom(page: Page, from: string) {
  await page.evaluate(() => {
    document.documentElement.dataset.dragTypes = ''
    window.addEventListener('dragstart', (e) => { document.documentElement.dataset.dragTypes = [...e.dataTransfer!.types].join() }, { once: true })
  })
  const src = page.locator(from).first()
  await expect(src).toBeVisible()
  const a = (await src.boundingBox())!
  const b = (await body(page).locator('p').nth(1).boundingBox())!
  await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2)
  await page.mouse.down()
  await page.mouse.move(b.x + 20, b.y + b.height / 2, { steps: 12 })
  await expect(page.locator('.drag-cursor.visible')).toHaveCount(1)
  await page.mouse.up()
  await expect(page.locator('.drag-cursor, .drag-hint')).toHaveCount(0)
  expect(await page.evaluate(() => document.documentElement.dataset.dragTypes)).toBe('application/x-linkvault')
}

test('从图标上拖起：进组、组内挪动都只有卡片，不带图片', async ({ page }) => {
  const cards = body(page).locator('.group-inline-card[data-bm-id="b1"]')
  await dragFrom(page, '.card[data-id="b1"] .card-logo img')
  await expect(cards).toHaveCount(1)
  await dragFrom(page, '.group-body[data-gid="g0"] .group-inline-card[data-bm-id="b1"] img')
  await expect(cards).toHaveCount(1)
  await expect(body(page).locator('.ProseMirror img:not(.group-inline-card img)')).toHaveCount(0)
})

test('站内拖放即使附带图片文件，也不当成外部图片上传', async ({ page }) => {
  const prevented = await page.evaluate(() => {
    const el = document.querySelector('.group-body[data-gid="g0"] .ProseMirror p')!
    const r = el.getBoundingClientRect()
    const dt = new DataTransfer()
    dt.items.add(new File(['x'], 'icon.png', { type: 'image/png' }))
    dt.setData('application/x-linkvault', JSON.stringify({ type: 'bm', id: 'b0', srcGid: null }))
    const init = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 5, clientY: r.top + 5 }
    el.dispatchEvent(new DragEvent('dragover', init))
    return !el.dispatchEvent(new DragEvent('drop', init))
  })
  expect(prevented).toBe(true)
  await expect(body(page).locator('.group-inline-card[data-bm-id="b0"]')).toHaveCount(1)
  // 上传分支会弹出「未登录 / 上传失败」类提示；站内拖放只应提示已加入
  await expect(page.locator('#toastWrap, .toast-container, .toast').first()).not.toContainText(/图片|上传/)
})
