import { describe, it, expect, vi } from 'vitest'
import DOMPurify from 'dompurify'
import {
  formatLightMarkdown,
  parseTurnContentSegments,
  mergeParsedCandidates,
} from '../../lib/ai/chatStreamParser.js'
import type { Category, CustomAttribute } from '../../types.js'
import type { AiCandidateBookmark } from '../../types/ai.js'

describe('chatStreamParser', () => {
  it('长回复按字符预算逐出旧缓存，保留最近的排版结果', () => {
    const sanitize = vi.spyOn(DOMPurify, 'sanitize')
    try {
      const text = '笔记'.repeat(14000)
      for (let i = 0; i < 11; i++) formatLightMarkdown(text + i)
      sanitize.mockClear()
      formatLightMarkdown(text + 10)
      expect(sanitize).not.toHaveBeenCalled()
      formatLightMarkdown(text + 0)
      expect(sanitize).toHaveBeenCalledOnce()
    } finally { sanitize.mockRestore() }
  })

  const dummyCats: Category[] = [
    { id: 'cat-1', name: '设计灵感', icon: '', color: '', order: 0 },
    { id: 'cat-2', name: '工具', icon: '', color: '', order: 1 },
  ]
  const dummyAttrs: CustomAttribute[] = [
    { id: 'attr-1', name: '免费', type: 'boolean' },
  ]

  describe('formatLightMarkdown', () => {
    it('正确将 ## 转换为标题，将 ** 转换为 strong', () => {
      const md = `## 推荐工具
这是**加粗说明**，还有\`code\`代码。`
      const html = formatLightMarkdown(md)

      expect(html).toContain('<h3 class="chat-flow-heading">推荐工具</h3>')
      expect(html).toContain('<strong>加粗说明</strong>')
      expect(html).toContain('<code class="chat-flow-code">code</code>')
    })

    it('被说明文字隔开的有序列表接着原来的序号', () => {
      const html = formatLightMarkdown('1. A\n\n说明\n\n2. B\n\n3) C')
      expect(html).toContain('<ol class="chat-flow-list chat-flow-ol"><li>A</li></ol>')
      expect(html).toContain('start="2"><li>B</li>')
      expect(html).toContain('start="3"><li>C</li>')
    })

    it('多层列表按缩进嵌套，任务列表显示勾选框', () => {
      const html = formatLightMarkdown('1. A\n   - x\n   - y\n2. B\n\n- [ ] 待办\n- [x] 完成')
      expect(html).toContain('<ol class="chat-flow-list chat-flow-ol"><li>A<ul class="chat-flow-list"><li>x</li><li>y</li></ul></li><li>B</li></ol>')
      expect(html).toContain('<li>☐ 待办</li><li>☑ 完成</li>')
      expect(formatLightMarkdown('匹配 *.js、*.ts 文件')).toContain('*.js、*.ts')
    })

    it('四级标题、引用、分隔线、斜体、删除线都排版，不露出原始符号', () => {
      const html = formatLightMarkdown('#### 小节\n> 引用\n> 第二行\n\n---\n\n这是*斜体*和~~删掉~~，2*3*4 不变')
      expect(html).toContain('<h4 class="chat-flow-heading">小节</h4>')
      expect(html).toContain('<blockquote class="chat-flow-quote">引用<br>第二行</blockquote>')
      expect(html).toContain('<hr')
      expect(html).toContain('<em>斜体</em>')
      expect(html).toContain('<del>删掉</del>')
      expect(html).toContain('2*3*4')
    })

    it('行内代码里的符号原样保留，未闭合的代码块不参与排版', () => {
      expect(formatLightMarkdown('`**x**`')).toContain('<code class="chat-flow-code">**x**</code>')
      expect(formatLightMarkdown('```js\nconst a = **b**')).toContain('const a = **b**')
    })

    it('链接：带括号和中文的地址完整，裸网址不吞掉后面的符号，引号不能撑破属性', () => {
      expect(formatLightMarkdown('[百科](https://zh.wikipedia.org/wiki/A_(B))')).toContain('href="https://zh.wikipedia.org/wiki/A_(B)"')
      expect(formatLightMarkdown('[x](https://a.com/中文)')).toContain('>x</a>')
      expect(formatLightMarkdown('**https://a.com**：好')).toContain('<strong><a href="https://a.com"')
      expect(formatLightMarkdown('<https://a.com/x>')).toContain('href="https://a.com/x"')
      const evil = document.createElement('div')
      evil.innerHTML = formatLightMarkdown('[x](https://a.com/"onmouseover="alert(1))')
      expect(evil.querySelector('a')?.hasAttribute('onmouseover')).toBe(false)
    })

    it('正确将列表项包裹在 ul/li 中', () => {
      const md = `- 优势一
- 优势二`
      const html = formatLightMarkdown(md)

      expect(html).toContain('<ul class="chat-flow-list">')
      expect(html).toContain('<li>优势一</li>')
      expect(html).toContain('<li>优势二</li>')
    })

    it('有效过滤 XSS 危险脚本标签', () => {
      const md = 'Hello <script>alert(1)</script> World'
      const html = formatLightMarkdown(md)

      expect(html).not.toContain('<script>')
      expect(html).toContain('Hello')
      expect(html).toContain('World')
    })

    it('有效剔除 HTML suggestions 注释块与未闭合的流式注释，绝不作为可见文本溢出到界面', () => {
      const md = '您想先从哪一项开始？\n\n<!-- suggestions: ["先给未打标的书签补标签", "看看回收站那2项是什么", "导出一份 JSON 备份"] -->'
      const html = formatLightMarkdown(md)

      expect(html).toContain('您想先从哪一项开始？')
      expect(html).not.toContain('suggestions:')
      expect(html).not.toContain('&lt;!--')
      expect(html).not.toContain('先给未打标的书签补标签')

      // 测试未闭合的流式注释块即刻被遮盖，不产生闪烁
      const streamingMd = '正在思考\n<!-- suggestions: ["好的，执'
      const streamingHtml = formatLightMarkdown(streamingMd)
      expect(streamingHtml).toContain('正在思考')
      expect(streamingHtml).not.toContain('suggestions:')
      expect(streamingHtml).not.toContain('&lt;!--')
    })

    it('正确解析基础 Markdown 表格并输出带有 .chat-flow-table-wrap 的标准 HTML 表格', () => {
      const md = `| 书签 | 建议标签 | 理由 |
|---|---|---|
| 抖音 (douyin.com) | 需要登录 | 不登录基本无法正常浏览推荐流 |`
      const html = formatLightMarkdown(md)

      expect(html).toContain('<div class="chat-flow-table-wrap">')
      expect(html).toContain('<table class="chat-flow-table">')
      expect(html).toContain('<th class="chat-flow-th">书签</th>')
      expect(html).toContain('<th class="chat-flow-th">建议标签</th>')
      expect(html).toContain('<th class="chat-flow-th">理由</th>')
      expect(html).toContain('<td class="chat-flow-td">抖音 (douyin.com)</td>')
      expect(html).toContain('<td class="chat-flow-td">需要登录</td>')
      expect(html).toContain('<td class="chat-flow-td">不登录基本无法正常浏览推荐流</td>')
      // 不应包含原始竖线语法
      expect(html).not.toContain('|---|---|---|')
    })

    it('支持多表格与普通文本/小标题混排，完美还原用户书签补打标签场景', () => {
      const md = `已为您梳理出待补打标签的书签：

一、国内平台（1个）

| 书签 | 建议标签 | 理由 |
|---|---|---|
| 抖音 (douyin.com) | 需要登录 | 不登录基本无法正常浏览推荐流 |

二、baraag.net 上的 9 个账号

这 9 条都是 baraag.net 上的个人主页。建议如下：

| 方案 | 标签打法 | 特点 |
|---|---|---|
| 方案 A（最小改动） | 9 条统一打「需要登录」 | 不新增标签 |
| 方案 B（推荐） | 9 条统一打新标签「baraag」 | **语义精准** |`

      const html = formatLightMarkdown(md)

      // 验证存在两个表格
      const tableMatches = html.match(/<table class="chat-flow-table">/g)
      expect(tableMatches?.length).toBe(2)

      // 验证普通文本与加粗格式正常包裹
      expect(html).toContain('<p class="chat-flow-para">一、国内平台（1个）</p>')
      expect(html).toContain('<p class="chat-flow-para">二、baraag.net 上的 9 个账号</p>')
      expect(html).toContain('<strong>语义精准</strong>')
      expect(html).not.toContain('|---|---|---|')
    })

    it('支持表格列对齐属性 (居左/居中/居右) 与转义竖线', () => {
      const md = `| 左对齐 | 居中 | 右对齐 |
| :--- | :---: | ---: |
| A | B \\| C | 100 |`

      const html = formatLightMarkdown(md)

      expect(html).toContain('<th class="chat-flow-th align-left" style="text-align: left">左对齐</th>')
      expect(html).toContain('<th class="chat-flow-th align-center" style="text-align: center">居中</th>')
      expect(html).toContain('<th class="chat-flow-th align-right" style="text-align: right">右对齐</th>')
      expect(html).toContain('<td class="chat-flow-td align-center" style="text-align: center">B | C</td>')
      expect(html).toContain('<td class="chat-flow-td align-right" style="text-align: right">100</td>')
    })
  })

  describe('parseTurnContentSegments', () => {
    it('正确解析随文图文混排的多个卡片与段落', () => {
      const content = `为你推荐好用的视频转 GIF 工具：

\`\`\`ulink-card
{"title":"Ezgif","url":"https://ezgif.com","suggestedCategory":"工具","tags":["免费"]}
\`\`\`
这是 Ezgif 的详细分析。
- 为什么选它：完全免费
- 适用人群：教程制作者

\`\`\`ulink-card
{"title":"AConvert","url":"https://aconvert.com","suggestedCategory":"工具","tags":["免费"]}
\`\`\`
这是 AConvert 的轻量评测。`

      const { segments, allCandidates } = parseTurnContentSegments(content, dummyCats, dummyAttrs)

      expect(segments).toHaveLength(5)
      expect(segments[0].type).toBe('text')
      expect((segments[0] as any).rawText).toContain('为你推荐好用的视频转 GIF 工具：')

      expect(segments[1].type).toBe('card')
      expect((segments[1] as any).candidate.title).toBe('Ezgif')
      expect((segments[1] as any).candidate.categoryId).toBe('cat-2')

      expect(segments[2].type).toBe('text')
      expect((segments[2] as any).rawText).toContain('这是 Ezgif 的详细分析')

      expect(segments[3].type).toBe('card')
      expect((segments[3] as any).candidate.title).toBe('AConvert')

      expect(segments[4].type).toBe('text')
      expect((segments[4] as any).rawText).toContain('这是 AConvert 的轻量评测')

      expect(allCandidates).toHaveLength(2)
    })

    it('处理无卡片的纯文本内容', () => {
      const content = '这是纯回答文本，没有任何卡片。'
      const { segments, allCandidates } = parseTurnContentSegments(content, dummyCats, dummyAttrs)

      expect(segments).toHaveLength(1)
      expect(segments[0].type).toBe('text')
      expect(allCandidates).toHaveLength(0)
    })

    it('流式生成中，当卡片处于未闭合阶段时隐藏半截 JSON 避免闪烁暴露', () => {
      const streamingContent = `为你推荐手绘白板工具：

\`\`\`ulink-card
{"title":"Excalidraw","url":"https://excalidraw`
      const { segments, allCandidates } = parseTurnContentSegments(streamingContent, dummyCats, dummyAttrs)

      // 卡片出现前的段落照常渲染，未闭合的 JSON 块被安全隐藏，换成同高占位（闭合后原位替换，后文不跳）
      expect(segments).toHaveLength(2)
      expect(segments[1].type).toBe('card-pending')
      expect(segments[0].type).toBe('text')
      expect((segments[0] as any).rawText).toContain('为你推荐手绘白板工具：')
      expect((segments[0] as any).html).not.toContain('Excalidraw')
      expect(allCandidates).toHaveLength(0)
    })

    it('处理空字符串输入', () => {
      const { segments, allCandidates } = parseTurnContentSegments('', dummyCats, dummyAttrs)
      expect(segments).toHaveLength(0)
      expect(allCandidates).toHaveLength(0)
    })
  })

  describe('mergeParsedCandidates', () => {
    const cand = (title: string, extra: Partial<AiCandidateBookmark> = {}): AiCandidateBookmark => ({
      title,
      url: `https://${title.toLowerCase()}.com`,
      notes: '',
      ...extra,
    })

    it('流式期间新到卡片持续合并进 turn.candidates（不只保留首批）', () => {
      const card1 = `\`\`\`ulink-card\n{"title":"Ezgif","url":"https://ezgif.com"}\n\`\`\``
      const card2 = `\`\`\`ulink-card\n{"title":"AConvert","url":"https://aconvert.com"}\n\`\`\``

      // 首批：仅第一张卡解析完成
      const first = parseTurnContentSegments(`推荐一：\n${card1}`, dummyCats, dummyAttrs)
      let candidates = mergeParsedCandidates(undefined, first.allCandidates)
      expect(candidates).toHaveLength(1)

      // 第二批：流式内容增长，两张卡都完整（全量重解析）
      const second = parseTurnContentSegments(`推荐一：\n${card1}\n推荐二：\n${card2}`, dummyCats, dummyAttrs)
      candidates = mergeParsedCandidates(candidates, second.allCandidates)

      // 后到的卡必须合入，不得因「已有首批」被丢弃
      expect(candidates).toHaveLength(2)
      expect(candidates?.map((c) => c.title)).toEqual(['Ezgif', 'AConvert'])
    })

    it('按 url|title 去重，重复解析不产生重复条目', () => {
      const parsed = [cand('a'), cand('b'), cand('a')]
      const merged = mergeParsedCandidates([cand('b')], parsed)
      expect(merged?.map((c) => c.title)).toEqual(['b', 'a'])
    })

    it('同一 URL 标题被流式补全时不产生重复卡片', () => {
      const existing = [cand('A', { url: 'https://same.example/' })]
      const parsed = [cand('A 完整标题', { url: 'https://same.example' })]
      const merged = mergeParsedCandidates(existing, parsed)
      expect(merged).toBe(existing)
    })

    it('既有条目优先保留，不重置 isAdded 等用户操作状态', () => {
      const existing = [cand('a', { isAdded: true, notes: '已存入前的备注' })]
      const merged = mergeParsedCandidates(existing, [cand('a', { isAdded: false, notes: '重解析的备注' }), cand('b')])
      expect(merged?.[0].isAdded).toBe(true)
      expect(merged?.[0].notes).toBe('已存入前的备注')
      expect(merged).toHaveLength(2)
    })

    it('无新增时返回原数组引用（渲染期不反复改写状态）', () => {
      const existing = [cand('a')]
      expect(mergeParsedCandidates(existing, [cand('a')])).toBe(existing)
      expect(mergeParsedCandidates(existing, [])).toBe(existing)
    })

    it('既有为空时以解析结果为准', () => {
      const parsed = [cand('a')]
      expect(mergeParsedCandidates(undefined, parsed)).toEqual(parsed)
      expect(mergeParsedCandidates([], parsed)).toEqual(parsed)
    })
  })
})
