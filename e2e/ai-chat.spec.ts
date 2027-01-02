/**
 * AI 对话全链路 e2e（mock 模型 SSE，无真实出站）
 *
 * 1. 流式渲染 + 候选卡片快捷存入落库：
 *    发送自然语言提问 → SSE 多段 content 增量流式渲染 → ```ulink-card``` 解析为内嵌候选卡
 *    → 点快捷存入 → 书签写入 localStorage（linkvault_v2）
 * 2. 行动卡片（Agent 工具调用）点击 → 落库：
 *    第 1 轮响应 content（含候选卡）+ tool_calls(create_workspace) → 行动卡片渲染且候选默认全选
 *    → 点执行 → createTopicWorkspace 建书签+组 → 完成态 + 续轮结论 + 落库
 * 3. 视频分流链路：b23 短链 + 用户提问 → extract-video Edge Function 提炼（URL 不吞中文、
 *    问题透传总结提示词）→ 来源分区候选卡 + 「AI 回答」总结
 * 4. 网址分流链路：普通网址 → 读取网页 → 网站介绍与随文推荐卡片
 *
 * 查询语句刻意避开 siteCommander 的站内指令/意图正则（新建分类/搭建XX工作台/移动到…等），
 * 确保走 MiMo 自然语言链路。分流用例均断言 mock 被调用/未被调用，确认真实经过目标分支（防假绿）。
 */
import { test, expect, type Page, type Route } from '@playwright/test'
// 已登录的 CloudBase 形态（内存云端，零真实出站）；2026-11-29 自 supabaseMock 迁移（Supabase 退役 P2-4）
import { gotoAppSignedIn, installCloudBaseSession } from './helpers/cloudbaseSession'

// 锁定 zh-CN：CI 浏览器默认 en-US，i18n 会渲染英文导致中文断言失配
test.beforeEach(async ({ page }) => {
  // app.html 的爬虫首图使用生产地址，本组用例从本地素材应答。
  await page.route('https://ulink.ren/logo.png', (route) => route.fulfill({ path: 'public/logo.png' }))
  await page.addInitScript(() => {
    localStorage.setItem('lv_locale', 'zh-CN')
  })
})

const FENCE = '```'

/** 单条 SSE 事件（OpenAI 兼容 delta 格式） */
function sse(events: Array<Record<string, unknown>>): string {
  return (
    events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join('') +
    'data: [DONE]\n\n'
  )
}

function deltaContent(text: string): Record<string, unknown> {
  return { choices: [{ delta: { content: text } }] }
}

function deltaToolCall(
  id: string,
  name: string,
  args: string,
): Record<string, unknown> {
  return {
    choices: [
      {
        delta: {
          tool_calls: [{ index: 0, id, function: { name, arguments: args } }],
        },
      },
    ],
  }
}

/** ulink-card 围栏 JSON（数组格式，2 个公网候选） */
function cardBlock(): string {
  const cards = [
    {
      title: 'Excalidraw',
      url: 'https://excalidraw.com',
      notes: '开源手绘风白板',
      tags: ['开源'],
    },
    {
      title: 'tldraw',
      url: 'https://tldraw.com',
      notes: '无限画布白板',
      tags: ['免费'],
    },
  ]
  return `${FENCE}ulink-card\n${JSON.stringify(cards)}\n${FENCE}`
}

/** 拦截 ai-chat Edge Function，返回给定 SSE 流 */
async function mockLlmSse(page: Page, handler: (reqCount: number, requestBody: string) => string) {
  let count = 0
  await page.route((u) => /\/(functions\/v1\/)?ai-chat$/.test(u.pathname), async (route: Route) => {
    const payload = route.request().postDataJSON() as { stream?: boolean }
    if (payload.stream === false) {
      await route.fulfill({
        headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' },
        json: { choices: [{ message: { content: '[]' } }] },
      })
      return
    }
    count++
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      headers: {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': '*',
      },
      body: handler(count, route.request().postData() || ''),
    })
  })
}

/** 打开 AI 侧边栏并等待输入框就绪 */
async function openAiPanel(page: Page) {
  await page.getByTestId('lv-card-grid').waitFor({ state: 'attached', timeout: 15000 })
  await page.locator('#btnToggleDetail').click()
  await expect(page.locator('.chat-textarea')).toBeVisible({ timeout: 5000 })
}

/** 落库断言：localStorage 缓存（linkvault_v2）包含目标 URL */
async function expectPersisted(page: Page, urlPart: string) {
  await page.waitForFunction(
    (part) => {
      const raw = localStorage.getItem('linkvault_v2') || ''
      return raw.includes(part)
    },
    urlPart,
    { timeout: 8000 },
  )
}

test.describe('AI 对话全链路（mock SSE）', () => {
  test('流式渲染 + 候选卡片快捷存入落库', async ({ page }) => {
    // dev 套件首条用例承接 Vite 依赖首次预构建，留足 90s 预算避免冷启抢时
    test.setTimeout(90000)
    const cb = await installCloudBaseSession(page)
    await mockLlmSse(page, () =>
      sse([
        deltaContent('推荐两个画图工具：'),
        deltaContent(`\n${cardBlock()}\n`),
        deltaContent('适合白板协作与草图场景。'),
      ]),
    )

    await gotoAppSignedIn(page, cb)
    await openAiPanel(page)

    await page.locator('.chat-textarea').fill('帮我推荐一些画图的网站')
    await page.locator('.chat-send-btn').click()

    // 流式正文渲染：ulink-card 前后文字切成两段（段落 → 卡片 → 段落）
    await expect(page.locator('.chat-flow-text').first()).toContainText('推荐两个画图工具', {
      timeout: 10000,
    })
    await expect(page.locator('.chat-flow-text').last()).toContainText('适合白板协作与草图场景', {
      timeout: 5000,
    })

    // ulink-card 解析出的内嵌候选卡
    const cards = page.locator('.ai-inline-card')
    await expect(cards).toHaveCount(2, { timeout: 10000 })
    await expect(cards.nth(0)).toContainText('Excalidraw')
    await expect(cards.nth(1)).toContainText('tldraw')

    // 快捷存入第一张候选 → 已存态 + 落库
    await cards.nth(0).locator('.inline-save-btn').click()
    await expect(cards.nth(0).locator('.inline-added-actions')).toBeVisible({ timeout: 5000 })
    await expectPersisted(page, 'excalidraw.com')
  })

  test('行动卡片（create_workspace）点击 → 建组落库 + 续轮结论', async ({ page }) => {
    test.setTimeout(60000)
    const cb = await installCloudBaseSession(page)
    await mockLlmSse(page, (n) => {
      if (n === 1) {
        // 第 1 轮：正文带候选卡 + create_workspace 工具调用
        return sse([
          deltaContent(`为你甄选的工具如下：\n${cardBlock()}\n`),
          deltaToolCall('call_ws_1', 'create_workspace', '{"topic":"AI工具台"}'),
        ])
      }
      // 续轮：工具结果回传后的结论文本
      return sse([
        deltaContent('已为你创建「AI工具台」工作台，两个工具均已存入。'),
      ])
    })

    await gotoAppSignedIn(page, cb)
    await openAiPanel(page)

    await page.locator('.chat-textarea').fill('帮我推荐一个AI工具导航站')
    await page.locator('.chat-send-btn').click()

    // 行动卡片出现，候选默认全选（2 个复选框均勾选）
    const actionCard = page.locator('.chat-action-card')
    await expect(actionCard).toBeVisible({ timeout: 15000 })
    const checkboxes = actionCard.locator('.action-candidate-checkbox')
    await expect(checkboxes).toHaveCount(2, { timeout: 5000 })
    await expect(checkboxes.nth(0)).toBeChecked()
    await expect(checkboxes.nth(1)).toBeChecked()

    // 执行 → 完成态 + 续轮结论渲染（续轮结论文本在行动卡片所在轮次内）
    await actionCard.locator('.action-card-btn').click()
    await expect(actionCard.locator('.action-card-done')).toBeVisible({ timeout: 15000 })
    const cardTurnText = page
      .locator('.chat-turn-item', { has: page.locator('.chat-action-card') })
      .locator('.chat-flow-text')
    await expect(cardTurnText).toContainText('已为你创建「AI工具台」工作台', { timeout: 10000 })
    // 执行结果消息（后置新轮次）包含主题名
    await expect(page.locator('.chat-flow-text').last()).toContainText('AI工具台', { timeout: 5000 })

    // createTopicWorkspace 真实建书签落库（两个候选 URL 均写入）
    await expectPersisted(page, 'excalidraw.com')
    await expectPersisted(page, 'tldraw.com')
  })
})

test.describe('AI 提问分流路由（mock）', () => {
  test('视频分流：b23 短链 → extract-video 提炼 + 用户问题透传总结', async ({ page }) => {
    test.setTimeout(60000)
    const cb = await installCloudBaseSession(page)

    // extract-video Edge Function mock：记录请求体，返回结构化文字源（简介/字幕/评论区）
    const extractCalls: Array<Record<string, unknown>> = []
    await page.route((u) => /\/(functions\/v1\/)?extract-video$/.test(u.pathname), async (route: Route) => {
      extractCalls.push(route.request().postDataJSON() || {})
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': '*',
        },
        body: JSON.stringify({
          source: 'bilibili',
          url: 'https://www.bilibili.com/video/BV1mock',
          title: '设计师必备效率工具分享',
          description:
            '本期推荐的工具：\n[Excalidraw](https://excalidraw.com) 开源手绘白板\n还有 tldraw https://www.tldraw.com',
          subtitles: '字幕里提到 https://penpot.app 是开源的设计工具',
          comments: ['评论区补充：即时设计 https://js.design 很好用'],
          degraded: false,
        }),
      })
    })

    // ai-chat mock：总结链路走 askLlm（同 SSE 端点），记录请求体断言问题透传
    const llmBodies: string[] = []
    await page.route((u) => /\/(functions\/v1\/)?ai-chat$/.test(u.pathname), async (route: Route) => {
      llmBodies.push(route.request().postData() || '')
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        headers: {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Headers': '*',
        },
        body: sse([deltaContent('本视频推荐了 Excalidraw 与 tldraw 等设计工具。')]),
      })
    })

    await gotoAppSignedIn(page, cb)
    await openAiPanel(page)

    await page
      .locator('.chat-textarea')
      .fill('https://b23.tv/abc123 帮我总结这个视频里推荐了哪些网站')
    await page.locator('.chat-send-btn').click()

    // 防假绿：extract-video 必须真实被调用一次，且 URL 提取遇中文截止（不得吞进问题文字）
    await expect
      .poll(() => extractCalls.length, { timeout: 15000 })
      .toBeGreaterThanOrEqual(1)
    expect(extractCalls[0]).toEqual({ url: 'https://b23.tv/abc123' })

    // 防假绿：总结提示词真实携带用户问题（答非所问回归锁）与抓取到的文字源内容
    await expect
      .poll(() => llmBodies.length, { timeout: 15000 })
      .toBeGreaterThanOrEqual(1)
    expect(llmBodies[0]).toContain('用户提问：帮我总结这个视频里推荐了哪些网站')
    expect(llmBodies[0]).toContain('Excalidraw')

    // 候选卡：简介 2 个 + 字幕 1 个 + 评论区 1 个（站内自链与资源噪声已过滤）
    const cards = page.locator('.ai-inline-card')
    await expect(cards).toHaveCount(4, { timeout: 10000 })
    await expect(cards.nth(0)).toContainText('Excalidraw')
    await expect(cards.nth(1)).toContainText('tldraw')

    // 携带问题 →「AI 回答」模式标签 + 总结正文渲染
    const turnText = page.locator('.chat-flow-text')
    // 模式标签以加粗渲染：精确断言是「回答」而非「内容速览」（只断言子串「回答」会被正文里任意「回答」误命中）
    await expect(turnText.first().locator('strong', { hasText: /^回答$/ })).toHaveCount(1, { timeout: 5000 })
    await expect(turnText.first().locator('strong', { hasText: /^内容速览$/ })).toHaveCount(0)
    await expect(turnText.first()).toContainText('本视频推荐了 Excalidraw 与 tldraw 等设计工具')
  })

  test('纯网址：先介绍网站，再展示可收藏的相关推荐', async ({ page }) => {
    test.setTimeout(60000)
    const cb = await installCloudBaseSession(page)
    const pageCalls: unknown[] = []
    const llmBodies: string[] = []
    await page.route((u) => /\/read-page$/.test(u.pathname), async (route) => {
      pageCalls.push(route.request().postDataJSON())
      await route.fulfill({
        headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' },
        json: { text: 'Title: Figma\nMarkdown Content:\n在线界面设计、交互原型和团队协作。' },
      })
    })
    await mockLlmSse(page, (_count, body) => {
      llmBodies.push(body)
      return sse([
        deltaContent('Figma 是在线界面设计与原型工具，适合设计团队。具体收费和使用限制未能从此页确认。\n\n也可以看看：\n'),
        deltaContent(cardBlock()),
        deltaContent('\n如果主要做草图和流程图，Excalidraw 的手绘白板更轻量。'),
      ])
    })

    await gotoAppSignedIn(page, cb)
    await openAiPanel(page)
    await page.locator('.chat-textarea').fill('https://www.figma.com/design/mock')
    await page.locator('.chat-send-btn').click()

    await expect(page.locator('.chat-flow-text').first()).toContainText('Figma 是在线界面设计与原型工具', { timeout: 15000 })
    await expect(page.locator('.chat-flow-text').last()).toContainText('主要做草图和流程图')
    expect(pageCalls).toEqual([{ url: 'https://www.figma.com/design/mock', maxChars: 1900 }])
    expect(llmBodies).toHaveLength(1)
    expect(llmBodies[0]).toContain('在线界面设计、交互原型和团队协作')
    expect(llmBodies[0]).toContain('核心功能、特色、适用人群、收费情况和使用限制')

    const cards = page.locator('.ai-inline-card')
    await expect(cards).toHaveCount(2)
    await expect(cards.first()).toContainText('Excalidraw')
    await cards.first().locator('.inline-save-btn').click()
    await expect(cards.first().locator('.inline-added-actions')).toBeVisible()
    await expectPersisted(page, 'excalidraw.com')
  })

  test('明确寻找替代品进入带卡片的对比回答', async ({ page }) => {
    const cb = await installCloudBaseSession(page)
    const llmBodies: string[] = []
    await mockLlmSse(page, (_count, body) => {
      llmBodies.push(body)
      return sse([
        deltaContent('两款替代工具各有取舍。\n\n'),
        deltaContent(cardBlock()),
        deltaContent('\n喜欢手绘草图可选 Excalidraw，需要探索无限画布可试 tldraw。'),
      ])
    })
    await gotoAppSignedIn(page, cb)
    await openAiPanel(page)
    await page.locator('.chat-textarea').fill('找类似 Figma 的网站')
    await page.locator('.chat-send-btn').click()
    await expect(page.locator('.ai-inline-card')).toHaveCount(2, { timeout: 15000 })
    await expect(page.locator('.chat-flow-text').first()).toContainText('替代工具各有取舍')
    expect(llmBodies[0]).toContain('找类似 Figma 的网站')
    expect(llmBodies[0]).toContain('先推荐，再按需求对比')
  })
})

test.describe('流式生成时手动上翻不抢控制权（真实浏览器滚动）', () => {
  async function installControllableStreamFetch(page: Page) {
    await page.addInitScript(() => {
      const origFetch = window.fetch.bind(window)
      let ctrl: ReadableStreamDefaultController<Uint8Array> | null = null
      const encoder = new TextEncoder()
      ;(window as unknown as Record<string, unknown>).__hasActiveSseStream = () => Boolean(ctrl)
      ;(window as unknown as Record<string, unknown>).__pushSseChunk = (text: string) => {
        if (!ctrl) return false
        const payload = `data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`
        ctrl.enqueue(encoder.encode(payload))
        return true
      }
      ;(window as unknown as Record<string, unknown>).__endSseStream = () => {
        if (!ctrl) return
        ctrl.enqueue(encoder.encode('data: [DONE]\n\n'))
        ctrl.close()
        ctrl = null
      }
      window.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
        if (/\/(functions\/v1\/)?ai-chat$/.test(new URL(url, location.origin).pathname)) {
          let isStream = false
          try {
            const parsed = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as { stream?: boolean }
            isStream = parsed.stream === true
          } catch {
            isStream = false
          }
          // queryExpand 走非流式（stream: false），直接快速返回空数组避免阻塞 4s 超时
          if (!isStream) {
            return new Response(JSON.stringify({ choices: [{ message: { content: '[]' } }] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            })
          }
          const stream = new ReadableStream<Uint8Array>({
            start(c) {
              ctrl = c
            },
          })
          return new Response(stream, {
            status: 200,
            headers: { 'Content-Type': 'text/event-stream' },
          })
        }
        return origFetch(input, init)
      }
    })
  }

  test('AiWorkspace 全屏工作台：流式期间滚轮上翻后保持阅读位置，不被后续增量拽回底部', async ({ page }) => {
    test.setTimeout(60000)
    const cb = await installCloudBaseSession(page)
    await installControllableStreamFetch(page)

    await gotoAppSignedIn(page, cb)
    await page.getByTestId('lv-card-grid').waitFor({ state: 'attached', timeout: 15000 })
    await page.locator('[data-testid="rail-item-ai"]').click()
    const ta = page.locator('.ai-minimal-textarea')
    await expect(ta).toBeVisible({ timeout: 5000 })
    await ta.fill('请详细展开说明 30 条建议')
    await ta.press('Enter')

    // 等待流建立后分批推入足够撑出滚动条的内容
    await page.waitForFunction(() => Boolean((window as unknown as { __hasActiveSseStream?: () => boolean }).__hasActiveSseStream?.()))
    const longPart = Array.from({ length: 28 }, (_, i) => `${i + 1}. 详尽建议条目 ${i + 1}：保持结构清晰与可维护性。`).join('\n')
    await page.evaluate((chunk) => {
      ;(window as unknown as { __pushSseChunk: (t: string) => boolean }).__pushSseChunk(chunk)
    }, longPart)

    const scrollView = page.locator('.ai-scroll-view')
    await expect.poll(async () => {
      return await scrollView.evaluate((el) => el.scrollHeight - el.clientHeight)
    }, { timeout: 8000 }).toBeGreaterThan(200)

    // 第 1 阶段：未手动上翻时应自动贴底
    await expect.poll(async () => {
      return await scrollView.evaluate((el) => Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight))
    }, { timeout: 5000 }).toBeLessThanOrEqual(24)

    // 第 2 阶段：鼠标移动到滚动区中心并用真实滚轮向上滚动
    const box = await scrollView.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await page.mouse.wheel(0, -320)

    await expect.poll(async () => {
      return await scrollView.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
    }, { timeout: 5000 }).toBeGreaterThan(100)

    const topAfterUserScroll = await scrollView.evaluate((el) => el.scrollTop)

    // 第 3 阶段：继续推入多批流式内容并完成流，scrollTop 不得被强行拽回页脚
    for (let k = 29; k <= 36; k++) {
      await page.evaluate((line) => {
        ;(window as unknown as { __pushSseChunk: (t: string) => boolean }).__pushSseChunk(line)
      }, `\n${k}. 后续流式补充条目 ${k}：持续生成内容检验滚动控制权。`)
      await page.waitForTimeout(30)
    }
    await page.evaluate(() => {
      ;(window as unknown as { __endSseStream: () => void }).__endSseStream()
    })

    await expect(page.locator('.chat-flow-text').last()).toContainText('后续流式补充条目 36', { timeout: 8000 })
    const topAfterStream = await scrollView.evaluate((el) => el.scrollTop)
    expect(Math.abs(topAfterStream - topAfterUserScroll)).toBeLessThanOrEqual(2)
  })

  test('DetailPanel 侧边 AI 栏：流式期间滚轮上翻后保持阅读位置，不被后续增量拽回底部', async ({ page }) => {
    test.setTimeout(60000)
    const cb = await installCloudBaseSession(page)
    await installControllableStreamFetch(page)

    await gotoAppSignedIn(page, cb)
    await openAiPanel(page)
    await page.locator('.chat-textarea').fill('侧边栏输出 30 条建议')
    await page.locator('.chat-send-btn').click()

    await page.waitForFunction(() => Boolean((window as unknown as { __hasActiveSseStream?: () => boolean }).__hasActiveSseStream?.()))
    const longPart = Array.from({ length: 28 }, (_, i) => `${i + 1}. 侧栏条目 ${i + 1}：保持阅读控制权。`).join('\n')
    await page.evaluate((chunk) => {
      ;(window as unknown as { __pushSseChunk: (t: string) => boolean }).__pushSseChunk(chunk)
    }, longPart)

    const scrollView = page.locator('#detailInner')
    await expect.poll(async () => {
      return await scrollView.evaluate((el) => el.scrollHeight - el.clientHeight)
    }, { timeout: 8000 }).toBeGreaterThan(200)

    await expect.poll(async () => {
      return await scrollView.evaluate((el) => Math.abs(el.scrollHeight - el.scrollTop - el.clientHeight))
    }, { timeout: 5000 }).toBeLessThanOrEqual(24)

    const box = await scrollView.boundingBox()
    expect(box).not.toBeNull()
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2)
    await page.mouse.wheel(0, -320)

    await expect.poll(async () => {
      return await scrollView.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight)
    }, { timeout: 5000 }).toBeGreaterThan(100)

    const topAfterUserScroll = await scrollView.evaluate((el) => el.scrollTop)

    for (let k = 29; k <= 36; k++) {
      await page.evaluate((line) => {
        ;(window as unknown as { __pushSseChunk: (t: string) => boolean }).__pushSseChunk(line)
      }, `\n${k}. 侧栏流式补充 ${k}：持续输出内容。`)
      await page.waitForTimeout(30)
    }
    await page.evaluate(() => {
      ;(window as unknown as { __endSseStream: () => void }).__endSseStream()
    })

    await expect(page.locator('.chat-flow-text').last()).toContainText('侧栏流式补充 36', { timeout: 8000 })
    const topAfterStream = await scrollView.evaluate((el) => el.scrollTop)
    expect(Math.abs(topAfterStream - topAfterUserScroll)).toBeLessThanOrEqual(2)
  })
})

test.describe('批量补齐备注和标签（mock）', () => {
  /** 导入 120 个没有备注的书签；前 2 个自带标签 */
  const csv = 'title,url,tags\n' + Array.from({ length: 120 }, (_, i) =>
    `补齐站${i},https://enrich${i}.example.com/deep/path,${i < 2 ? '旧标签' : ''}`).join('\n')

  async function setup(page: Page, onBatch: (n: number) => Promise<void> | void, opts: { pro?: boolean; csv?: string } = {}) {
    const cb = await installCloudBaseSession(page)
    if (opts.pro) {
      await page.route((u) => u.pathname.endsWith('/rpc/my_entitlement'), (route) => route.request().method() === 'OPTIONS'
        ? route.fallback()
        : route.fulfill({
          headers: { 'Access-Control-Allow-Origin': '*' },
          json: { plan_id: 'pro_month', plan_name: 'PRO', status: 'active', expires_at: null, features: {} },
        }))
    }
    const bodies: string[] = []
    const turnIds = new Set<string>()
    await page.route((u) => /\/(functions\/v1\/)?ai-chat$/.test(u.pathname), async (route: Route) => {
      const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' }
      if (route.request().method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors })
      const body = route.request().postDataJSON() as { messages: Array<{ content: string }> }
      bodies.push(body.messages[1].content)
      turnIds.add(route.request().headers()['x-ulink-turn-id'])
      await onBatch(bodies.length)
      const n = (body.messages[1].content.match(/^\d+\. /gm) || []).length
      const rows = Array.from({ length: n }, (_, i) => (i === 5 ? { i: 6, d: '', t: [] } : { i: i + 1, d: `用途说明${i + 1}`, t: ['新标签'] }))
      await route.fulfill({ headers: cors, json: { choices: [{ message: { content: JSON.stringify(rows) } }] } }).catch(() => {})
    })
    await gotoAppSignedIn(page, cb)
    // 登录窗口关闭时首次同步可能还在确认数据归属。等示例书签落到模拟云端且同步锁释放，
    // 避免在导入预览期间切换归属，触发跨账号写保护。
    await expect.poll(() => cb.live('bookmarks').length, { timeout: 20000 }).toBeGreaterThan(0)
    await page.evaluate(() => navigator.locks.request('linkvault-sync', async () => {}))
    await page.locator('#importFile').setInputFiles({ name: 'b.csv', mimeType: 'text/csv', buffer: Buffer.from(opts.csv || csv) })
    await page.getByTestId('lv-import-confirm').click()
    await expectPersisted(page, 'enrich119.example.com')
    await page.keyboard.press('Escape')
    await openAiPanel(page)
    return { bodies, turnIds }
  }
  const saved = (page: Page) => page.evaluate(() => {
    const d = JSON.parse(localStorage.getItem('linkvault_v2') || '{}')
    const names = Object.fromEntries(d.customAttributes.filter((a: { deletedAt?: number }) => !a.deletedAt).map((a: { id: string; name: string }) => [a.id, a.name]))
    return d.bookmarks.filter((b: { url: string }) => b.url.includes('enrich')).map((b: { title: string; notes: string; attributes: Record<string, boolean> }) => ({
      title: b.title, notes: b.notes, tags: Object.keys(b.attributes).map((k) => names[k]).filter(Boolean),
    })) as Array<{ title: string; notes: string; tags: string[] }>
  })

  test('导入标签可见 → 一句话出预览 → 取消一项 → 应用 → 撤销', async ({ page }) => {
    test.setTimeout(90000)
    const { bodies, turnIds } = await setup(page, () => {})
    expect((await saved(page)).find((b) => b.title === '补齐站0')!.tags).toEqual(['旧标签'])

    await page.locator('.chat-textarea').fill('帮我把所有书签的备注和标签都补齐')
    await page.locator('.chat-send-btn').click()
    const card = page.locator('.chat-draft-diff-card')
    await expect(card).toBeVisible({ timeout: 15000 })
    expect(turnIds.size).toBe(1)
    expect(bodies.join()).not.toContain('deep/path')
    expect((await saved(page)).every((b) => !b.notes)).toBe(true)
    await expect(card).not.toContainText('归类迁移')
    if (process.env.LV_SHOT) { await card.scrollIntoViewIfNeeded(); await page.screenshot({ path: process.env.LV_SHOT }) }

    const row = card.locator('.diff-item-row', { hasText: '补齐站3' }).first()
    const skipped = (await row.locator('.diff-item-name').textContent())!.trim()
    await row.locator('input').uncheck()
    await card.locator('.diff-apply-btn').click()
    await expect(card.locator('.diff-completed-notice')).toBeVisible()
    await expect.poll(async () => (await saved(page)).filter((b) => b.notes).length).toBeGreaterThan(100)
    const after = await saved(page)
    expect(after.find((b) => b.title === skipped)).toMatchObject({ notes: '', tags: [] })
    expect(after.find((b) => b.title === '补齐站0')!.tags).toEqual(['旧标签'])
    expect(after.filter((b) => b.tags.includes('新标签')).length).toBeGreaterThan(100)

    // 下一步：用刚补的标签搜一下，走本地搜索、不再请求 AI
    const pill = page.locator('.suggested-reply-pill', { hasText: '在书签里搜「新标签」' })
    await expect(pill).toBeInViewport()
    if (process.env.LV_SHOT) await page.screenshot({ path: process.env.LV_SHOT + '-enrich.png' })
    const asked = bodies.length
    await pill.click()
    await expect(page.locator('#cardGrid .card').first()).toContainText('补齐站')
    const n = (await page.locator('.chat-flow-text').last().textContent())!.match(/有 (\d+) 个/)![1]
    await expect(page.getByText(`${n} 个`, { exact: true })).toBeVisible()
    if (process.env.LV_SHOT) await page.screenshot({ path: process.env.LV_SHOT + '-search.png' })
    expect(bodies.length).toBe(asked)

    await page.locator('.chat-textarea').fill('/undo')
    await page.locator('.chat-send-btn').click()
    await expect.poll(async () => (await saved(page)).filter((b) => b.notes || b.tags.includes('新标签')).length).toBe(0)
  })

  test('会员连续补齐：先看一批，应用后一次做完剩下的，可整批撤销', async ({ page }) => {
    test.setTimeout(90000)
    const big = 'title,url\n' + Array.from({ length: 700 }, (_, i) => `补齐站${i},https://enrich${i}.example.com/`).join('\n')
    const { turnIds } = await setup(page, () => {}, { pro: true, csv: big })
    const noted = async () => (await saved(page)).filter((b) => b.notes).length
    const shot = async (name: string) => { if (process.env.LV_SHOT) await page.screenshot({ path: `${process.env.LV_SHOT}-${name}.png` }) }

    await page.locator('.chat-textarea').fill('补齐备注和标签')
    await page.locator('.chat-send-btn').click()
    const card = page.locator('.chat-draft-diff-card')
    await expect(card).toBeVisible({ timeout: 15000 })
    await expect(page.locator('.suggested-reply-pill', { hasText: '连续补齐' })).toHaveCount(0)
    await card.locator('.diff-apply-btn').click()
    const pill = page.locator('.suggested-reply-pill', { hasText: '连续补齐剩下的备注和标签' })
    await expect(pill).toBeInViewport()
    await shot('offer')
    const first = await noted()
    const asked = turnIds.size

    await pill.click()
    const ok = page.getByTestId('lv-confirm-ok')
    await expect(page.getByText('最多用 2 次 AI 提问')).toBeVisible()
    await shot('confirm')
    await ok.click()
    await expect(page.locator('.chat-flow-text').last()).toContainText('个书签补上内容', { timeout: 30000 })
    await shot('done')
    // 页面本身不能比窗口高，否则定位卡片时整页会往上错位
    expect(await page.evaluate(() => document.getElementById('app')!.scrollHeight - innerHeight)).toBeLessThanOrEqual(0)
    expect(turnIds.size - asked).toBe(2)
    await expect.poll(noted).toBeGreaterThan(first + 350)

    await page.locator('.chat-textarea').fill('撤销')
    await page.locator('.chat-send-btn').click()
    await expect.poll(noted).toBe(first)
  })

  test('中途停止：保留已完成的部分', async ({ page }) => {
    test.setTimeout(90000)
    await setup(page, (n) => (n === 1 ? undefined : new Promise((r) => setTimeout(r, 20000))))
    await page.locator('.chat-textarea').fill('补齐备注和标签')
    await page.locator('.chat-send-btn').click()
    await expect(page.locator('.thinking-label')).toContainText('已完成 50 /', { timeout: 15000 })
    await page.getByRole('button', { name: '停止生成' }).click()
    await expect(page.locator('.chat-draft-diff-card')).toBeVisible({ timeout: 5000 })
    await expect(page.locator('.chat-flow-text').last()).toContainText('已按你的要求停下')
  })
})
