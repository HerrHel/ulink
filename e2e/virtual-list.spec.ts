/**
 * 大量书签（超过 100 条进入虚拟列表）的排版：导入后仍是原布局，卡片等高、间距一致，
 * 滚动、键盘导航、展开与 AI 引用定位都准确。
 */
import { test, expect, type Page } from '@playwright/test'

test.use({ locale: 'zh-CN', viewport: { width: 1280, height: 720 } })

const COUNT = 160
/** 第 40、41 条带备注，其余只有标题和网址（与浏览器导出的收藏夹一致） */
const HTML = '<!DOCTYPE NETSCAPE-Bookmark-file-1>\n<DL><p>\n'
  + Array.from({ length: COUNT }, (_, i) => `<DT><A HREF="https://site${i}.example.com/">站点 ${i}</A>`
    + (i === 40 || i === 41 ? `\n<DD>第 ${i} 条的备注` : '')).join('\n')
  + '\n</DL><p>'

async function importMany(page: Page) {
  await page.route(/^https?:\/\/(?!localhost)/, r => r.abort())
  await page.goto('/app', { waitUntil: 'domcontentloaded' })
  await page.getByTestId('lv-retention-import').click({ timeout: 15000 })
  // 电脑先出导出步骤，手机直接选文件
  const chooser = page.waitForEvent('filechooser')
  const choose = page.getByTestId('lv-import-guide-choose')
  await choose.click({ timeout: 5000 })
  await (await chooser).setFiles({ name: 'bookmarks.html', mimeType: 'text/html', buffer: Buffer.from(HTML) })
  await expect(page.locator('#cardGrid.virtual-scroll')).toBeVisible({ timeout: 15000 })
}

const setLayout = (page: Page, mode: string) => page.evaluate(async (m) => {
  const url = '/src/stores/ui.ts'
  const { useUIStore } = await import(/* @vite-ignore */ url)
  useUIStore().layoutMode = m
}, mode)

/** 已渲染卡片按行归并：每行的顶边与各卡高度 */
const rows = (page: Page) => page.evaluate(() => {
  const map = new Map<number, number[]>()
  for (const el of document.querySelectorAll<HTMLElement>('#cardGrid .card-list-inner > .card')) {
    map.set(el.offsetTop, [...(map.get(el.offsetTop) || []), el.offsetHeight])
  }
  return [...map].map(([top, heights]) => ({ top, heights }))
})

/** 同行等高、行间距处处等于 gap；返回出现过的卡片高度 */
async function expectTidy(page: Page, gap: number) {
  let list: Awaited<ReturnType<typeof rows>> = []
  await expect(async () => {
    list = await rows(page)
    expect(list.length).toBeGreaterThan(3)
    for (const [i, row] of list.entries()) {
      expect(new Set(row.heights).size).toBe(1)
      if (i) expect(row.top - list[i - 1].top - list[i - 1].heights[0]).toBe(gap)
    }
  }).toPass({ timeout: 5000 })
  return { heights: [...new Set(list.map(r => r.heights[0]))].sort((a, b) => a - b), columns: Math.max(...list.map(r => r.heights.length)) }
}

async function scrollPanel(page: Page, y: number) {
  await page.evaluate((top) => { document.querySelector('#panelContent')!.scrollTop = top }, y)
  await page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))))
}

const card = (page: Page, title: string) => page.locator('#cardGrid .card').filter({ has: page.getByText(title, { exact: true }) })

test('大宫格导入 160 条后仍是多列：卡片固定高度、行间距一致，备注完整显示', async ({ page }) => {
  await importMany(page)
  const seen = new Set<number>()
  let columns = 0
  for (let y = 0; y < 9000; y += 900) {
    await scrollPanel(page, y)
    const r = await expectTidy(page, 12)
    r.heights.forEach(h => seen.add(h))
    columns = Math.max(columns, r.columns)
  }
  expect(columns).toBe(3)
  expect([...seen].sort((a, b) => a - b)).toEqual([232])

  // 备注没有被裁掉
  await page.evaluate(() => { document.querySelector('#panelContent')!.scrollTop = 0 })
  const note = page.locator('#cardGrid .card-notes', { hasText: '第 40 条的备注' })
  await expect(async () => {
    if (!await note.count()) await page.evaluate(() => { document.querySelector('#panelContent')!.scrollTop += 600 })
    expect(await note.evaluate(el => {
      const body = el.closest('.card-body')!
      return el.scrollHeight <= el.clientHeight + 1 && body.scrollHeight <= body.clientHeight + 1
    }, undefined, { timeout: 200 })).toBe(true)
  }).toPass({ timeout: 15000, intervals: [50] })

  // 滚到底：最后一张卡完整可见，没有多余空白
  await scrollPanel(page, 1e6)
  const tail = await page.evaluate(() => {
    const inner = document.querySelector('#cardGrid .card-list-inner')!.getBoundingClientRect()
    return document.querySelector('#cardGrid')!.getBoundingClientRect().bottom - inner.bottom
  })
  expect(Math.abs(tail)).toBeLessThanOrEqual(1)
})

// 1000px 宽走平板断点（卡片高度与间距和电脑不同）
for (const width of [1280, 1000]) {
  test(`${width}px 大宫格：虚拟滚动前后卡片尺寸、列数、间距完全相同`, async ({ page }) => {
    await page.setViewportSize({ width, height: 720 })
    const shape = () => page.evaluate(() => {
      const cards = [...document.querySelectorAll<HTMLElement>('#cardGrid .card-list-inner > .card')].slice(0, 6)
      return cards.map(c => [c.offsetLeft - cards[0].offsetLeft, c.offsetTop - cards[0].offsetTop, c.offsetWidth, c.offsetHeight])
    })
    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    await expect(page.getByTestId('lv-retention-import')).toBeVisible({ timeout: 15000 })
    await expect(page.locator('#cardGrid.virtual-scroll')).toHaveCount(0)
    const before = await shape()
    expect(before.length).toBe(6)
    await importMany(page)
    await expect.poll(shape).toEqual(before)
  })
}

test('滚动时已显示的卡片不跳动，AI 引用能定位到未渲染的卡片', async ({ page }) => {
  await importMany(page)
  // 每次滚动 300px，仍在画面里的卡片应恰好上移 300px
  const drift = await page.evaluate(async () => {
    const panel = document.querySelector('#panelContent')!
    const frame = () => new Promise(r => requestAnimationFrame(r))
    let worst = 0
    for (let i = 0; i < 20; i++) {
      const mid = [...document.querySelectorAll('#cardGrid .card')].find(c => c.getBoundingClientRect().top > 450)!
      const before = mid.getBoundingClientRect().top
      const from = panel.scrollTop
      panel.scrollTop = from + 300
      const moved = panel.scrollTop - from
      for (let k = 0; k < 3; k++) await frame()
      if (moved === 300) worst = Math.max(worst, Math.abs(before - mid.getBoundingClientRect().top - 300))
    }
    return worst
  })
  expect(drift).toBeLessThanOrEqual(1)

  await scrollPanel(page, 0)
  const located = await page.evaluate(async () => {
    const dataUrl = '/src/stores/data.ts'
    const locatorUrl = '/src/lib/ai/cardLocator.ts'
    const { useDataStore } = await import(/* @vite-ignore */ dataUrl)
    const { locateAndHighlightCard } = await import(/* @vite-ignore */ locatorUrl)
    const id = useDataStore().bookmarks.find((b: { title: string }) => b.title === '站点 80').id
    const rendered = !!document.querySelector(`#cardGrid [data-id="${id}"]`)
    const r = await locateAndHighlightCard({ id, smooth: false })
    return { rendered, success: r.success }
  })
  expect(located).toEqual({ rendered: false, success: true })
  await expect(card(page, '站点 80')).toBeInViewport({ ratio: 1 })
})

test('列表：等高等距，键盘跨屏准确，展开的卡片完整撑开', async ({ page }) => {
  await importMany(page)
  await setLayout(page, 'list')
  expect(await expectTidy(page, 8)).toEqual({ heights: [82], columns: 1 })

  await page.locator('#cardGrid .card').first().focus()
  await page.keyboard.press('End')
  const focused = page.locator('#cardGrid .card:focus')
  await expect(focused).toBeInViewport({ ratio: 1 })
  const last = await focused.innerText()
  await page.keyboard.press('Home')
  await expect(focused).toBeInViewport({ ratio: 1 })
  expect(await focused.innerText()).not.toBe(last)
  for (let i = 0; i < 25; i++) await page.keyboard.press('ArrowDown')
  await expect(focused).toBeInViewport({ ratio: 1 })
  expect(await page.evaluate(() => [...document.querySelectorAll('#cardGrid .card')].indexOf(document.activeElement!))).toBeGreaterThan(5)

  // 展开上手指南笔记：正文撑开，后面的卡片顺延而不是被盖住
  await scrollPanel(page, 0)
  const guide = page.locator('#cardGrid .group-card').first()
  await guide.locator('.list-expand-btn').click()
  await expect.poll(async () => (await guide.boundingBox())!.height).toBeGreaterThan(150)
  expect((await expectTidy(page, 8)).heights.length).toBe(2)
})

test.describe('手机', () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  test('列表等高等距，小宫格保持图标网格', async ({ page }) => {
    await importMany(page)
    for (const y of [0, 4000, 1e6]) {
      await scrollPanel(page, y)
      expect(await expectTidy(page, 8)).toEqual({ heights: [82], columns: 1 })
    }
    await setLayout(page, 'mini-grid')
    await expect(page.locator('#cardGrid.mini-grid-view .card-tile').first()).toBeVisible()
  })
})
