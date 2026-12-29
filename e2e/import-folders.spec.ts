import { test, expect, type Page } from '@playwright/test'

test.use({ locale: 'zh-CN' })

const links = (prefix: string, n: number) =>
  Array.from({ length: n }, (_, i) => `<DT><A HREF="https://${prefix}${i}.example.com/">${prefix}${i}</A>`).join('\n')

/** Chrome 导出的形态：书签栏里有散落的书签、两个文件夹（其一带子文件夹） */
const HTML = `<!DOCTYPE NETSCAPE-Bookmark-file-1>
<H1>Bookmarks</H1>
<DL><p>
<DT><H3 PERSONAL_TOOLBAR_FOLDER="true">书签栏</H3>
<DL><p>
${links('loose', 2)}
<DT><H3>菜谱收集</H3>
<DL><p>
${links('cook', 6)}
<DT><H3>烘焙</H3>
<DL><p>
${links('bake', 3)}
</DL><p>
</DL><p>
<DT><H3>旅行计划</H3>
<DL><p>
${links('trip', 4)}
</DL><p>
</DL><p>
</DL><p>`

async function pickFile(page: Page) {
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  await expect(page.getByTestId('lv-retention-banner')).toHaveAttribute('data-kind', 'coldStartImport', { timeout: 15000 })
  await page.locator('#importFile').setInputFiles({ name: 'bookmarks.html', mimeType: 'text/html', buffer: Buffer.from(HTML) })
  const dialog = page.getByTestId('lv-import-preview')
  await expect(dialog).toContainText('15 个书签 · 2 个分类 · 1 个标签', { timeout: 10000 })
  await expect(dialog).toContainText('菜谱收集、旅行计划')
  await expect(dialog.getByRole('checkbox', { name: '子文件夹转成标签（1 个）' })).toBeChecked()
  // 电脑与手机宽度下都不横向溢出
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 720 })
    if (process.env.LV_SHOT) await page.screenshot({ path: `${process.env.LV_SHOT}-${width}.png` })
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1), `${width}px 宽时不横向溢出`).toBe(true)
  }
  await page.setViewportSize({ width: 1280, height: 720 })
  return dialog
}

test('子文件夹转成标签：导入后能按标签看到；取消勾选则不建标签', async ({ page }) => {
  const dialog = await pickFile(page)
  const box = page.getByTestId('lv-import-subtags')
  await box.uncheck()
  await expect(dialog).toContainText('子文件夹里的书签会并入上一层分类')
  await expect(dialog).not.toContainText('1 个标签')
  await box.check()
  await expect(dialog).toContainText('15 个书签 · 2 个分类 · 1 个标签')
  await page.getByTestId('lv-import-confirm').click()
  await expect(dialog).toHaveCount(0)
  const nav = page.getByRole('navigation', { name: '导航' })
  await nav.getByRole('button', { name: '菜谱收集 9' }).click({ timeout: 10000 })
  const card = (name: string) => page.getByTestId('lv-card-grid').getByRole('listitem', { name, exact: true })
  await expect(card('bake0').getByText('烘焙', { exact: true })).toBeVisible()
  await expect(card('cook0').getByText('烘焙', { exact: true })).toHaveCount(0)
  if (process.env.LV_SHOT) await page.screenshot({ path: `${process.env.LV_SHOT}-done.png` })
})

test('导入带文件夹的书签文件：按文件夹分类，刷新后仍在，不再提示 AI 整理', async ({ page }) => {
  const dialog = await pickFile(page)
  await dialog.getByRole('radio', { name: '按文件夹分类' }).check()
  await page.getByTestId('lv-import-subtags').uncheck()
  await page.getByTestId('lv-import-confirm').click()
  await expect(dialog).toHaveCount(0)

  const nav = page.getByRole('navigation', { name: '导航' })
  await expect(nav.getByRole('button', { name: '旅行计划 4' })).toBeVisible({ timeout: 10000 })
  // 子文件夹「烘焙」的 3 条并入上层
  await expect(nav.getByRole('button', { name: '菜谱收集 9' })).toBeVisible()
  await expect(page.getByText('书签栏', { exact: true })).toHaveCount(0)
  await expect(page.getByText('烘焙', { exact: true })).toHaveCount(0)
  // 只剩 2 个未分类，不到 AI 整理提示的门槛
  await expect(page.getByTestId('lv-retention-banner')).toHaveAttribute('data-kind', 'guestLocalSync')

  await page.reload({ waitUntil: 'domcontentloaded' })
  await nav.getByRole('button', { name: '旅行计划 4' }).click({ timeout: 15000 })
  const grid = page.getByTestId('lv-card-grid')
  await expect(grid.getByText('trip0', { exact: true })).toBeVisible()
  await expect(grid.getByText('cook0', { exact: true })).toHaveCount(0)
})

test('导入带文件夹的书签文件：都放进未分类时照旧提示 AI 整理', async ({ page }) => {
  const dialog = await pickFile(page)
  await dialog.getByRole('radio', { name: '都放进未分类' }).check()
  await page.getByTestId('lv-import-confirm').click()
  const banner = page.getByTestId('lv-retention-banner')
  await expect(banner).toHaveAttribute('data-kind', 'aiOrganizeImport', { timeout: 10000 })
  await expect(banner).toContainText('15 个书签还没分类')
  await expect(page.getByText('旅行计划', { exact: true })).toHaveCount(0)
})
