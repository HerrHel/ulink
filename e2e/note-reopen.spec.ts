import { test, expect } from '@playwright/test'

test.use({ serviceWorkers: 'block', viewport: { width: 1400, height: 900 } })

test('切换笔记复用编辑器分包，编辑内容按笔记隔离并在刷新后保留', async ({ page }) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('notes-seeded')) return
    sessionStorage.setItem('notes-seeded', '1')
    localStorage.setItem('linkvault_v2', JSON.stringify({
      customAttributes: [], categories: [{ id: 'uncategorized', name: 'Local', order: 0 }],
      bookmarks: [],
      siblingGroups: ['甲', '乙'].map((name, order) => ({
        id: 'note' + order, name, categoryId: 'uncategorized', icon: '', order, isExpanded: false,
        attributes: {}, bookmarkIds: [], notes: '<p>原文' + name + '</p>', updatedAt: 1, useCount: 0,
      })),
    }))
  })
  const requests: string[] = []
  page.on('request', req => {
    if (/\/GroupEditor-[^/]+\.js$/.test(req.url())) requests.push(req.url())
  })
  await page.goto('/app')
  const focus = page.locator('.group-card-focus')
  const editor = focus.locator('.ProseMirror')
  const open = async (i: number, text: string) => {
    await page.locator('[data-group-id="note' + i + '"] .card-titlewrap').first().click()
    await expect(editor).toHaveText(text, { timeout: 15000 })
  }
  const close = () => page.locator('.panel-title-group-icon').click()
  await open(0, '原文甲')
  await editor.click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('已编辑')
  await expect(editor).toHaveText('原文甲已编辑')
  await close()
  await open(1, '原文乙')
  await close()
  await open(0, '原文甲已编辑')
  await close()
  if (process.env.LV_E2E_PROD) expect(requests).toHaveLength(1)
  await expect.poll(() => page.evaluate(() => localStorage.getItem('linkvault_v2'))).toContain('原文甲已编辑')
  await page.reload()
  await open(0, '原文甲已编辑')
  await close()
  await open(1, '原文乙')
})

test('图文长笔记编辑自动保存，远处图片滚动到附近再下载', async ({ page }) => {
  const env = process.env.LV_E2E_PROD ? 'ulink-d1g5srvjo54b1886a' : 'test-env'
  const base = 'https://' + env + '.api.tcloudbasegateway.com/v1/storages/object/public/group-images/local/long/'
  const images = new Set<string>()
  await page.route(base + '**', route => {
    images.add(route.request().url())
    return route.fulfill({ contentType: 'image/png', body: Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64') })
  })
  await page.addInitScript(prefix => {
    if (sessionStorage.getItem('long-seeded')) return
    sessionStorage.setItem('long-seeded', '1')
    const notes = '<p>笔记开头</p>' + Array.from({ length: 40 }, (_, i) =>
      '<p><img src="' + prefix + i + '.png" width="160" height="160"></p>' + '<p>正文</p>'.repeat(10)
    ).join('')
    localStorage.setItem('linkvault_v2', JSON.stringify({
      customAttributes: [], categories: [{ id: 'uncategorized', name: 'Local', order: 0 }], bookmarks: [],
      siblingGroups: [{ id: 'long', name: '图文测试', categoryId: 'uncategorized', icon: '', order: 0,
        isExpanded: false, attributes: {}, bookmarkIds: [], notes, updatedAt: 1, useCount: 0 }],
    }))
  }, base)
  await page.goto('/app')
  const open = () => page.locator('[data-group-id="long"] .card-titlewrap').first().click()
  await open()
  const doc = page.locator('.group-card-focus .ProseMirror')
  const pictures = doc.locator('[data-resize-container] img[src]')
  await expect(pictures).toHaveCount(40)
  await doc.locator('p').first().click()
  await page.keyboard.press('End')
  await page.keyboard.insertText('自动保存成功')
  await expect.poll(() => page.evaluate(() => localStorage.getItem('linkvault_v2'))).toContain('自动保存成功')
  await expect.poll(() => images.has(base + '0.png')).toBe(true)
  console.log('NOTE_IMAGES_BEFORE_SCROLL', images.size)
  expect(images.has(base + '39.png')).toBe(false)
  await pictures.last().scrollIntoViewIfNeeded()
  await expect.poll(() => images.has(base + '39.png')).toBe(true)
  await page.reload()
  await expect(doc.locator('p').first()).toContainText('自动保存成功')
  await expect(pictures).toHaveCount(40)
})
