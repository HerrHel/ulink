/**
 * 已有同一网页时：先提示，允许「仍然保存」（2026-12-25）
 */
import { test, expect, type Page } from '@playwright/test'
import { gotoAppSignedIn, installCloudBaseSession } from './helpers/cloudbaseSession'
import { bookmarkRow, createCloudBaseBackend } from './helpers/cloudbaseMock'
import { card, isProd, newDevice, syncNow } from './helpers/cloudbaseDevice'

test.beforeEach(async ({ page }) => {
  await page.route('https://api.xinac.net/**', (route) => route.abort())
  await page.addInitScript(() => {
    localStorage.setItem('lv_setup_done', '1')
    localStorage.setItem('lv_locale', 'zh-CN')
  })
})

const saved = (page: Page) => page.getByTestId('lv-card-grid').getByText('重复测试甲', { exact: true })

async function shareIn(page: Page, url: string) {
  await page.goto(`/app?ext_save=1&ext_save_url=${encodeURIComponent(url)}&ext_save_title=${encodeURIComponent('重复测试甲')}`, { waitUntil: 'domcontentloaded' })
}

test('手动添加：返回保留填写内容，仍然保存后多一份', async ({ page }) => {
  await shareIn(page, 'https://dup.example/x')
  await expect(page.getByText('已存到本机「未分类」')).toBeVisible({ timeout: 15000 })
  await page.getByTestId('lv-add').click()
  const modal = page.getByTestId('lv-bm-modal')
  await page.getByTestId('lv-bm-url').fill('http://www.dup.example/x/')
  await page.getByTestId('lv-bm-title').fill('重复测试乙')
  await page.getByTestId('lv-bm-save').click()
  await expect(page.getByText('书签里已有这个网页')).toBeVisible()
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/dialog.png` })
  await page.getByRole('button', { name: '返回', exact: true }).click()
  await expect(page.getByTestId('lv-bm-title')).toHaveValue('重复测试乙')
  await page.getByTestId('lv-bm-save').click()
  await page.getByText('仍然保存', { exact: true }).click()
  await expect(modal).toBeHidden()
  await expect(page.getByText('重复测试乙', { exact: true }).first()).toBeAttached()
})

test('手机分享 / 扩展退回保存：提示里点「仍然保存」，随后仍能撤销', async ({ page }) => {
  await shareIn(page, 'https://dup.example/x')
  await expect(page.getByText('已存到本机「未分类」')).toBeVisible({ timeout: 15000 })
  await expect(saved(page)).toHaveCount(1)
  await page.waitForTimeout(1500) // 等落盘
  await shareIn(page, 'https://dup.example/x?utm_source=wx')
  await expect(page.getByText('已经存过「重复测试甲」')).toBeVisible({ timeout: 15000 })
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/toast.png` })
  await page.getByRole('button', { name: '仍然保存' }).click()
  await expect(saved(page)).toHaveCount(2)
  await page.getByRole('button', { name: '撤回' }).click()
  await expect(saved(page)).toHaveCount(1)
})

test('首页粘贴网址：提示已在列表里，可仍然保存', async ({ page }) => {
  // 关过「在网页上直接存」的引导，存下后留在输入框里接着存
  await page.addInitScript(() => localStorage.setItem('lv_web_save_guide', '{"off":true}'))
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  const url = page.getByTestId('lv-retention-url')
  await url.fill('dup.example/x', { timeout: 15000 })
  await page.getByTestId('lv-retention-add').click()
  await expect(url).toHaveValue('', { timeout: 10000 })
  await url.fill('http://dup.example/x/')
  await page.getByTestId('lv-retention-add').click()
  const force = page.getByTestId('lv-retention-force')
  await expect(force).toBeVisible({ timeout: 10000 })
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/banner.png` })
  await force.click()
  await expect(url).toHaveValue('', { timeout: 10000 })
  await expect(force).toBeHidden()
})

type Rows = () => Promise<string[]>
async function importDuplicates(page: Page): Promise<Rows> {
  const bm = (id: string, url: string, extra = {}) => ({
    id, title: id, url, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized', parentId: null,
    order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1, ...extra,
  })
  const bookmarks = [
    bm('甲', 'https://merge.example/x', { notes: '甲备注', useCount: 9 }),
    bm('乙', 'http://www.merge.example/x', { username: 'me', password: 'cHcx' }),
    bm('丙', 'https://merge.example/x?utm_source=a', { username: 'other', password: 'cHcy' }),
    bm('路由一', 'https://merge.example/#/a'), bm('路由二', 'https://merge.example/#/b'),
    bm('己', 'https://sub.merge.example/'), bm('庚', 'https://sub.merge.example/#a', { parentId: '甲' }),
    bm('丁', 'https://two.merge.example/'), bm('戊', 'https://two.merge.example/#top', { notes: '戊备注' }),
  ]
  await page.locator('#importFile').setInputFiles({
    name: 'b.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ bookmarks, siblingGroups: [], categories: [], customAttributes: [] })),
  })
  await page.getByTestId('lv-import-confirm').click()
  const rows = () => page.evaluate(() => (JSON.parse(localStorage.getItem('linkvault_v2') || '{"bookmarks":[]}').bookmarks as Array<Record<string, string>>)
    .filter((b) => b.url.includes('merge.example') && !b.deletedAt).map((b) => `${b.title}|${b.username}|${b.notes}`).sort())
  await expect.poll(rows).toHaveLength(9)
  await page.keyboard.press('Escape')
  return rows
}

test('AI 合并重复：先出可勾选的预览，账号不同的留着，「撤销」后还原', async ({ page }) => {
  test.setTimeout(60000)
  const cb = await installCloudBaseSession(page)
  await gotoAppSignedIn(page, cb)
  // 登录弹窗关闭时首轮同步可能还在补推示例书签。等初始数据到达模拟云端再生成导入预览。
  await expect.poll(() => cb.liveFor('bookmarks', cb.user.sub).length, { timeout: 20000 }).toBeGreaterThan(0)
  const rows = await importDuplicates(page)
  const before = await rows()
  await page.locator('#btnToggleDetail').click()
  const send = async (text: string) => {
    await page.locator('.chat-textarea').fill(text)
    await page.locator('.chat-send-btn').click()
  }
  await send('/dedup')
  await expect(page.locator('.chat-draft-diff-card')).toBeVisible()
  expect(await rows()).toEqual(before)
  await page.getByRole('button', { name: '确认应用所选变更' }).click()
  await expect.poll(rows).toHaveLength(7)
  expect(await rows()).toContainEqual(expect.stringMatching(/^甲\|(me|other)\|甲备注$/))
  await send('/undo')
  await expect.poll(rows).toEqual(before)
})

test('设置里的清理工具：改选保留项、取消一条、确认后合并，关掉再开仍能撤回', async ({ page }) => {
  test.setTimeout(60000)
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  await page.getByTestId('lv-card-grid').waitFor({ state: 'attached', timeout: 15000 })
  const rows = await importDuplicates(page)
  const before = await rows()
  await page.getByTestId('lv-btn-settings').click()
  await page.getByTestId('settings-tab-data').click()
  await page.getByTestId('lv-dedup-open').click()
  const panel = page.getByTestId('lv-dedup-panel')
  const ask = page.getByRole('dialog', { name: '确认操作' })
  await expect(panel.getByTestId('lv-dedup-group')).toHaveCount(2)
  await expect(panel).not.toContainText('路由一')
  await expect(panel).not.toContainText('cHcx')
  await expect(panel.getByTestId('lv-dedup-nested')).toContainText('另有 1 组')
  if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/dedup.png` })
  await panel.getByRole('checkbox', { name: /合并「(甲|乙|丙)」/ }).uncheck()
  await panel.getByRole('button', { name: '改为保留这条' }).last().click()
  await panel.getByTestId('lv-dedup-run').click()
  await ask.getByRole('button', { name: '取消', exact: true }).click()
  expect(await rows()).toEqual(before)
  await panel.getByTestId('lv-dedup-run').click()
  await ask.getByRole('button', { name: '确定', exact: true }).click()
  await expect.poll(rows).toHaveLength(8)
  await page.keyboard.press('Escape')
  await expect(panel).toBeHidden()
  await expect(page.getByTestId('lv-settings-drawer')).toBeVisible()
  // 手机返回键同样只关这一层
  await page.getByTestId('lv-dedup-open').click()
  await page.goBack()
  await expect(panel).toBeHidden()
  await expect(page.getByTestId('lv-settings-drawer')).toBeVisible()
  await page.getByTestId('lv-dedup-open').click()
  if (process.env.SHOT) {
    await page.setViewportSize({ width: 375, height: 720 })
    await page.waitForTimeout(1500)
    await page.screenshot({ path: `${process.env.SHOT}/dedup-mobile.png` })
  }
  await panel.getByTestId('lv-dedup-undo').click()
  await expect.poll(rows).toEqual(before)
  await expect(panel.getByTestId('lv-dedup-group')).toHaveCount(2)
})

test('两台设备：甲在清理面板合并，乙同步后只剩一条且内容齐全；甲撤回，乙也恢复两条', async ({ browser }) => {
  test.skip(!isProd, '同步链路只在生产构建上跑')
  test.setTimeout(120000)
  const backend = createCloudBaseBackend()
  const at = Date.now() - 60000
  backend.seed('bookmarks', { ...bookmarkRow('m1', '保留甲', 'http://two-dev.example/x', at), use_count: 9 })
  backend.seed('bookmarks', { ...bookmarkRow('m2', '副本乙', 'https://two-dev.example/x', at), username: 'me', notes: '副本备注' })
  const a = await newDevice(browser, backend), b = await newDevice(browser, backend)
  try {
    for (const d of [a, b]) for (const t of ['保留甲', '副本乙']) await expect(card(d.page, t)).toBeVisible({ timeout: 15000 })
    await a.page.getByTestId('lv-btn-settings').click()
    await a.page.getByTestId('settings-tab-data').click()
    await a.page.getByTestId('lv-dedup-open').click()
    const panel = a.page.getByTestId('lv-dedup-panel')
    await expect(panel).toContainText('网址会改为：https://two-dev.example/x')
    await panel.getByTestId('lv-dedup-run').click()
    await a.page.getByRole('dialog', { name: '确认操作' }).getByRole('button', { name: '确定', exact: true }).click()
    // 合并后不必手动同步，会自动上传
    await expect.poll(() => !!backend.row('bookmarks', 'm2')?.deleted_at, { timeout: 20000 }).toBe(true)
    expect(backend.row('bookmarks', 'm1')).toMatchObject({ url: 'https://two-dev.example/x', username: 'me', notes: '副本备注' })
    await syncNow(b.page)
    await expect(card(b.page, '副本乙')).toHaveCount(0, { timeout: 15000 })
    await expect(card(b.page, '保留甲')).toBeVisible()

    await panel.getByRole('button', { name: /撤回上次合并/ }).click()
    await expect.poll(() => backend.row('bookmarks', 'm2')?.deleted_at ?? null, { timeout: 20000 }).toBeNull()
    await expect.poll(() => backend.row('bookmarks', 'm1')?.username || '', { timeout: 20000 }).toBe('')
    await syncNow(b.page)
    await expect(card(b.page, '副本乙')).toBeVisible({ timeout: 15000 })
    expect(backend.row('bookmarks', 'm1')).toMatchObject({ url: 'http://two-dev.example/x' })
    for (const d of [a, b]) await expect(d.page.getByTestId('lv-conflict-banner')).toHaveCount(0)
  } finally {
    await Promise.all([a, b].map(d => d.context.close()))
  }
})
