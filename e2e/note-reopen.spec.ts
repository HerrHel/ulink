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
