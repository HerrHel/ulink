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
  await page.getByTestId('lv-import-confirm').click()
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

for (const [device, viewport] of [['电脑', { width: 1280, height: 720 }], ['手机宽度', { width: 390, height: 844 }]] as const) {
  test(`${device}小宫格：虚拟滚动前后每个图标的位置与尺寸相同`, async ({ page }) => {
    await page.setViewportSize(viewport)
    await page.route(/^https?:\/\/(?!localhost)/, r => r.abort())
    await page.goto('/app', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('#cardGrid .card').first()).toBeVisible({ timeout: 15000 })
    /** 放 n 个书签：名字长短混排，有的行全是一行名字、有的行含两行名字 */
    const fill = (n: number) => page.evaluate(async (count) => {
      const [dataUrl, uiUrl] = ['/src/stores/data.ts', '/src/stores/ui.ts']
      const { useDataStore } = await import(/* @vite-ignore */ dataUrl)
      const { useUIStore } = await import(/* @vite-ignore */ uiUrl)
      const ds = useDataStore()
      const ui = useUIStore()
      const base = ds.bookmarks[0]
      ds.siblingGroups = []
      Object.assign(ui, { layoutMode: 'mini-grid', sortMode: 'order', sortDir: 'asc' })
      ds.bookmarks = Array.from({ length: count }, (_, i) => ({
        ...base, id: 't' + i, parentId: null, pinnedAt: undefined, order: i, icon: '', url: `https://t${i}.example.com/`,
        title: i % 23 === 7 ? `名字特别长需要换行显示的站点 ${i}` : `站 ${i}`,
      }))
    }, n)
    const tiles = () => page.evaluate(() => {
      const origin = document.querySelector('#cardGrid')!.getBoundingClientRect()
      return Object.fromEntries([...document.querySelectorAll<HTMLElement>('#cardGrid .card-tile')].map(c => {
        const r = c.getBoundingClientRect()
        return [c.dataset.id!, [r.left - origin.left, r.top - origin.top, r.width, r.height]]
      }))
    })

    await fill(600)
    await expect(page.locator('#cardGrid .card-tile')).toHaveCount(600)
    await expect(page.locator('#cardGrid.virtual-scroll')).toHaveCount(0)
    await page.waitForTimeout(800) // 入场动画结束
    const plain = await tiles()
    expect(new Set(Object.values(plain).map(r => Math.round(r[3]))).size).toBe(2)

    await fill(640)
    await expect(page.locator('#cardGrid.virtual-scroll')).toBeVisible()
    const max = await page.evaluate(() => document.querySelector('#panelContent')!.scrollHeight)
    const down = Array.from({ length: Math.ceil(max / 500) }, (_, i) => i * 500)
    let compared = 0
    const off: string[] = []
    for (const y of [...down, ...[...down].reverse()]) {
      await scrollPanel(page, y)
      const now = await tiles()
      for (const [id, box] of Object.entries(now)) {
        if (!plain[id]) continue
        compared++
        if (box.some((v, k) => Math.abs(v - plain[id][k]) >= 1)) off.push(`${id} @${y}`)
      }
    }
    expect(off).toEqual([])
    expect(compared).toBeGreaterThan(600)

    // 直接跳到没渲染过的位置再往回滚，画面里的图标不跳动
    await fill(600)
    await fill(1500)
    await scrollPanel(page, 8000)
    const drift = await page.evaluate(async () => {
      const panel = document.querySelector('#panelContent')!
      const frame = () => new Promise(r => requestAnimationFrame(r))
      let worst = 0
      for (let i = 0; i < 12; i++) {
        const mid = [...document.querySelectorAll('#cardGrid .card')].find(c => c.getBoundingClientRect().top > 300)!
        const before = mid.getBoundingClientRect().top
        panel.scrollTop -= 200
        for (let k = 0; k < 3; k++) await frame()
        worst = Math.max(worst, Math.abs(mid.getBoundingClientRect().top - before - 200))
      }
      return worst
    })
    expect(drift).toBeLessThanOrEqual(1)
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

test('刚切换布局、行高还没重新量完时按 End，焦点仍落在最后一张卡', async ({ page }) => {
  await importMany(page)
  // 列表 → 大宫格 → 列表：来回切在同一帧内就按键，不给测量留时间
  const missed = await page.evaluate(async () => {
    const uiUrl = '/src/stores/ui.ts'
    const { useUIStore } = await import(/* @vite-ignore */ uiUrl)
    const ui = useUIStore()
    const frame = () => new Promise(r => requestAnimationFrame(r))
    let miss = 0
    for (let i = 0; i < 6; i++) {
      ui.layoutMode = 'grid'
      for (let k = 0; k < 5; k++) await frame()
      ui.layoutMode = 'list'
      await Promise.resolve()
      await new Promise(r => queueMicrotask(() => queueMicrotask(() => r(null))))
      const first = document.querySelector<HTMLElement>('#cardGrid .card')!
      first.focus()
      first.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
      for (let k = 0; k < 6; k++) await frame()
      const cards = [...document.querySelectorAll('#cardGrid .card')]
      const el = document.activeElement!
      const r = el.getBoundingClientRect()
      if (el !== cards[cards.length - 1] || r.bottom > innerHeight || r.top < 0) miss++
      document.querySelector('#panelContent')!.scrollTop = 0
      for (let k = 0; k < 5; k++) await frame()
    }
    return miss
  })
  expect(missed).toBe(0)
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
