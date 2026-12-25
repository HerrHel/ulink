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
  const dialog = page.locator('.modal-mask.open')
  await expect(dialog).toContainText('文件里有 15 条书签', { timeout: 10000 })
  await expect(dialog).toContainText('2 个文件夹（菜谱收集、旅行计划）')
  // 说明在标题下方另起一行，且没有被按钮裁掉（电脑与手机宽度都查）
  for (const width of [1280, 360]) {
    await page.setViewportSize({ width, height: 720 })
    if (process.env.LV_SHOT) await page.screenshot({ path: `${process.env.LV_SHOT}-${width}.png` })
    const ok = await dialog.locator('.choice-option').evaluateAll((els) => els.every((el) => {
      const label = el.querySelector('.choice-option-label')!.getBoundingClientRect()
      const desc = el.querySelector('.choice-option-desc')!.getBoundingClientRect()
      const box = el.getBoundingClientRect()
      return desc.top >= label.bottom && desc.right <= box.right && desc.bottom <= box.bottom && el.scrollWidth <= el.clientWidth
    }))
    expect(ok, `${width}px 宽时选项文字显示完整`).toBe(true)
  }
  await page.setViewportSize({ width: 1280, height: 720 })
  return dialog
}

test('导入带文件夹的书签文件：按文件夹分类，刷新后仍在，不再提示 AI 整理', async ({ page }) => {
  const dialog = await pickFile(page)
  await dialog.getByRole('button', { name: '按文件夹分类' }).click()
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
  await dialog.getByRole('button', { name: '都放进未分类' }).click()
  const banner = page.getByTestId('lv-retention-banner')
  await expect(banner).toHaveAttribute('data-kind', 'aiOrganizeImport', { timeout: 10000 })
  await expect(banner).toContainText('15 个书签还没分类')
  await expect(page.getByText('旅行计划', { exact: true })).toHaveCount(0)
})
