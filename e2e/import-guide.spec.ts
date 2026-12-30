import { test, expect } from '@playwright/test'

test.use({ locale: 'zh-CN' })

/** 电脑新用户：先看导出步骤再选文件；导入后教他在别的网页上直接存 */
test('电脑点导入先给步骤，选文件后导入，并教在网页上直接存', async ({ page }) => {
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  const banner = page.getByTestId('lv-retention-banner')
  await expect(banner).toHaveAttribute('data-kind', 'coldStartImport', { timeout: 15000 })
  await page.getByTestId('lv-retention-import').click()
  const guide = page.getByTestId('lv-import-guide')
  await expect(guide).toContainText('导出书签')
  await page.keyboard.press('Escape')
  await expect(guide).toHaveCount(0)

  await page.getByTestId('lv-retention-import').click()
  const chooser = page.waitForEvent('filechooser')
  await page.getByTestId('lv-import-guide-choose').click()
  await (await chooser).setFiles({
    name: 'bookmarks.html',
    mimeType: 'text/html',
    buffer: Buffer.from('<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n<DT><A HREF="https://one.example.com/">站点一</A>\n</DL><p>'),
  })
  await page.getByTestId('lv-import-confirm').click()
  await expect(banner).toHaveAttribute('data-kind', 'webSave', { timeout: 10000 })
  await expect(banner).toContainText('1 个书签已导入')
})

test('电脑粘贴与示例书签同站的网址：直接存成独立卡片，不弹选择', async ({ page }) => {
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  const banner = page.getByTestId('lv-retention-banner')
  await page.getByTestId('lv-retention-url').fill('github.com/vuejs/core', { timeout: 15000 })
  await page.getByTestId('lv-retention-url').press('Enter')
  await expect(banner).toContainText('已存好：', { timeout: 10000 })
  await expect(page.locator('.modal-mask.open')).toHaveCount(0)
})
