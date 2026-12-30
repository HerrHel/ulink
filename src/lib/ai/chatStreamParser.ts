/**
 * chatStreamParser.ts — 对话流随文内嵌卡片切片与轻量排版解析器
 *
 * 核心功能：
 * 1. 将混排了 ```ulink-card 结构标记的正文，按出现顺序切分为「富文本段落」与「原生内嵌卡片」；
 * 2. 对普通文本段落进行轻量、无杂质的 Markdown 格式化（小标题、加粗、项目符号），消除 raw 语法符号；
 * 3. 严格使用 DOMPurify 进行 XSS 防护；
 * 4. 自动匹配用户现有的 categories 与 attributes，补全 Favicon 与元数据。
 */

import DOMPurify from 'dompurify'
import type { Category, CustomAttribute } from '../../types.js'
import type { AiCandidateBookmark } from '../../types/ai.js'
import { parseCandidateDetails } from './candidateDetails.js'
import { isPrivateUrl } from './urlGuard.js'
import { fixUrl } from '../../utils.js'
import { onLeavePrivateSpace } from '../privateSpace.js'

export type ChatContentSegment =
  | { type: 'text'; html: string; rawText: string }
  | {
      type: 'card'
      candidate: AiCandidateBookmark
      /** 同一网站在正文里再次出现：渲染为紧凑链接，不再重复整张卡 */
      compact?: boolean
      /** 正文里找不到提及位置的卡片：收在回复末尾「相关网站」下 */
      trailing?: boolean
    }
  /** 流式中已出现 ```ulink-card 但尚未闭合：先占住一张卡的高度，闭合后原位替换，正文不跳动 */
  | { type: 'card-pending' }

/**
 * 解析表格行并按竖线拆分单元格（支持 \| 转义）
 */
function splitTableRow(line: string): string[] {
  const trimmed = line.trim()
  if (!trimmed.includes('|')) return []
  let raw = trimmed
  if (raw.startsWith('|')) raw = raw.slice(1)
  if (raw.endsWith('|')) raw = raw.slice(0, -1)
  const cells: string[] = []
  let current = ''
  let escaped = false
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '\\' && !escaped) {
      escaped = true
      current += ch
      continue
    }
    if (ch === '|' && !escaped) {
      cells.push(current.trim().replace(/\\\|/g, '|'))
      current = ''
    } else {
      current += ch
    }
    escaped = false
  }
  cells.push(current.trim().replace(/\\\|/g, '|'))
  return cells
}

/**
 * 判断是否为表格的表头对齐分隔行 (如 |---|:---:|---:|)
 */
function isTableDelimiter(cells: string[]): boolean {
  if (cells.length === 0) return false
  return cells.every(c => /^\s*:?-{1,}:?\s*$/.test(c))
}

function _escapeHtml(s: string): string {
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

interface ListLine {
  indent: number
  /** 有序列表的序号；无序为 null */
  num: number | null
  body: string
}

function parseListLine(line: string): ListLine | null {
  const m = line.match(/^(\s*)(?:[*+-]|(\d{1,9})[.)])\s+(.+)$/)
  if (!m) return null
  // 任务列表的勾选框换成符号
  const body = m[3].replace(/^\[([ xX])\]\s+/, (_, x) => (x === ' ' ? '☐ ' : '☑ '))
  return { indent: m[1].replace(/\t/g, '    ').length, num: m[2] ? Number(m[2]) : null, body }
}

/**
 * 从第 from 行起渲染一个列表，缩进更深的行作为上一项的子列表。
 * 列表常被说明文字或空行隔开，有序列表接着原来的序号，否则每段都从 1 数起。
 */
function renderList(lines: string[], from: number): { html: string; next: number } {
  const first = parseListLine(lines[from])!
  const ordered = first.num !== null
  const items: string[] = []
  let i = from
  while (i < lines.length) {
    const cur = parseListLine(lines[i])
    if (!cur) break
    // 差 1 格多半是没对齐，仍算同级
    if (cur.indent > first.indent + 1) {
      const sub = renderList(lines, i)
      items[items.length - 1] += sub.html
      i = sub.next
      continue
    }
    if (cur.indent < first.indent || (cur.num !== null) !== ordered) break
    items.push(cur.body)
    i++
  }
  const inner = items.map((x) => `<li>${x}</li>`).join('')
  if (!ordered) return { html: `<ul class="chat-flow-list">${inner}</ul>`, next: i }
  const start = first.num === 1 ? '' : ` start="${first.num}"`
  return { html: `<ol class="chat-flow-list chat-flow-ol"${start}>${inner}</ol>`, next: i }
}

/** 链接里的半角引号会撑破属性，转成百分号编码 */
function _linkHtml(url: string, label: string): string {
  const href = url.replace(/"/g, '%22').replace(/'/g, '%27')
  return `<a href="${href}" target="_blank" rel="noopener noreferrer" class="chat-flow-link">${label}</a>`
}

/**
 * 排版结果缓存：流式输出时每来几个字，整个对话的所有轮次都会重新排版一遍，
 * 没有变化的段落直接取上次结果（最久没用到的先淘汰）。
 */
const HTML_CACHE_MAX = 300
// 流式回答会产生大量逐渐变长的中间版本，同时限制原文和渲染结果的总字符数。
const HTML_CACHE_CHARS = 512 * 1024
let cachedChars = 0
const _htmlCache = new Map<string, string>()
// 私密空间的对话内容不留在内存里
onLeavePrivateSpace(() => {
  _htmlCache.clear()
  cachedChars = 0
})

/**
 * 极简、安全的轻量 Markdown 格式化（消除 ## 与 **，带来原生杂志级纸质排版）
 */
export function formatLightMarkdown(raw: string): string {
  if (!raw) return ''
  let html = _htmlCache.get(raw)
  if (html === undefined) {
    html = _renderLightMarkdown(raw)
    const size = raw.length + html.length
    if (size > HTML_CACHE_CHARS / 4) return html
    cachedChars += size
  } else _htmlCache.delete(raw)
  _htmlCache.set(raw, html)
  while (_htmlCache.size > HTML_CACHE_MAX || cachedChars > HTML_CACHE_CHARS) {
    const [key, value] = _htmlCache.entries().next().value!
    cachedChars -= key.length + value.length
    _htmlCache.delete(key)
  }
  return html
}

function _renderLightMarkdown(raw: string): string {

  // 0. 剔除 HTML 注释（如 <!-- suggestions: [...] -->），未闭合的流式注释也即刻遮盖
  // 占位符用私有区字符包住：先从原文剔除这两个字符，正文就写不出占位符（曾因正文自带占位符无限递归）
  let text = raw
    .replace(/[\uE000\uE001]/g, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<!--[\s\S]*$/g, '')

  // 0.1 提取并占位围栏代码块 (```lang\n...\n```)，防止其内部代码被后续行内语法（行内代码/链接/加粗）干扰破坏
  const codeBlocks: string[] = []
  // 流式输出中尚未闭合的代码块一直取到末尾，免得半截代码先被当成正文排版、闭合后又跳变
  text = text.replace(/```[^\s`]*[ \t]*\n([\s\S]*?)(?:```|$)/g, (_, code) => {
    const idx = codeBlocks.length
    const cleanCode = _escapeHtml(code.replace(/\n+$/, ''))
    codeBlocks.push(`<pre class="chat-flow-pre"><code class="chat-flow-code">${cleanCode}</code></pre>`)
    return `\n\n\uE000CODEBLOCK_${idx}\uE001\n\n`
  })

  // 1. 转义基础 HTML 实体防注入
  text = text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')

  // 2. 行内代码与链接先换成占位符，里面的 * _ ~ | 等符号不再参与后面的排版
  const tokens: string[] = []
  const hold = (html: string) => `\uE000TK_${tokens.push(html) - 1}\uE001`
  const restore = (s: string): string =>
    s.replace(/\uE000TK_(\d+)\uE001/g, (m, n) => (tokens[Number(n)] === undefined ? m : restore(tokens[Number(n)])))
  const emphasize = (s: string) =>
    s
      .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*\w])\*(?![\s.])([^*\n]+?)\*(?![*\w])/gm, (m, pre, body) => (/\s$/.test(body) ? m : `${pre}<em>${body}</em>`))
      .replace(/~~(?!\s)([^~\n]+?)~~/g, '<del>$1</del>')
  text = text.replace(/`([^`\n]+)`/g, (_, code) => hold(`<code class="chat-flow-code">${code}</code>`))
  // Markdown 链接：地址可含中文与一层成对括号（维基百科条目常见）
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s()]*(?:\([^\s()]*\)[^\s()]*)*)\)/g, (_, label, url) =>
    hold(_linkHtml(url, emphasize(label))),
  )
  // 裸网址：紧跟在后面的标点、加粗符号、尖括号不算网址的一部分
  text = text.replace(/https?:\/\/[a-zA-Z0-9\-._~:/?#[\]@!$&*+,;=%]+/g, (m) => {
    const url = m.replace(/&[lg]t;.*$/, '').replace(/(?:[.,:!?]|\*\*?|~~)+$/, '')
    return hold(_linkHtml(url, url)) + m.slice(url.length)
  })

  // 3. 加粗 / 斜体 / 删除线
  text = emphasize(text)

  // 4. 标题语法：一二级用 h3，三级及以下用 h4
  text = text.replace(/^(#{1,6})[ \t]+(.+)$/gm, (_, marks, body) => {
    const tag = marks.length > 2 ? 'h4' : 'h3'
    return `<${tag} class="chat-flow-heading">${body}</${tag}>`
  })

  // 6. 按行解析块级元素（标题、表格、列表、普通段落）
  const lines = text.split('\n')
  const blocks: string[] = []
  let textBuffer: string[] = []

  const flushTextBuffer = () => {
    if (textBuffer.length > 0) {
      const p = textBuffer.join('<br>')
      if (p.trim()) {
        blocks.push(`<p class="chat-flow-para">${p}</p>`)
      }
      textBuffer = []
    }
  }

  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const trimmedLine = line.trim()

    // 空行：冲刷段落
    if (!trimmedLine) {
      flushTextBuffer()
      i++
      continue
    }

    // 标题语法：作为独立块级元素
    if (/^<h[34]\b/.test(trimmedLine)) {
      flushTextBuffer()
      blocks.push(trimmedLine)
      i++
      continue
    }

    // 围栏代码块占位还原
    const cbMatch = trimmedLine.match(/^\uE000CODEBLOCK_(\d+)\uE001$/)
    if (cbMatch) {
      flushTextBuffer()
      blocks.push(codeBlocks[Number(cbMatch[1])])
      i++
      continue
    }

    // 代码块起始：以 ``` 开头
    if (trimmedLine.startsWith('```')) {
      flushTextBuffer()
      const codeLines: string[] = []
      i++
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i])
        i++
      }
      if (i < lines.length) i++
      blocks.push(`<pre class="chat-flow-pre"><code class="chat-flow-code">${codeLines.join('\n')}</code></pre>`)
      continue
    }

    // 分隔线
    if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmedLine)) {
      flushTextBuffer()
      blocks.push('<hr class="chat-flow-hr">')
      i++
      continue
    }

    // 引用：连续的 > 行合成一段（此时 > 已转义）
    if (trimmedLine.startsWith('&gt;')) {
      flushTextBuffer()
      const quoted: string[] = []
      while (i < lines.length && lines[i].trim().startsWith('&gt;')) {
        quoted.push(lines[i].trim().replace(/^&gt;\s?/, ''))
        i++
      }
      blocks.push(`<blockquote class="chat-flow-quote">${quoted.join('<br>')}</blockquote>`)
      continue
    }

    // 检查是否为表格起始：当前行包含竖线，且下一行为表头分隔行 (如 |---|---|)
    if (i + 1 < lines.length) {
      const headerCells = splitTableRow(line)
      const nextCells = splitTableRow(lines[i + 1])
      if (
        headerCells.length >= 2 &&
        isTableDelimiter(nextCells) &&
        Math.abs(headerCells.length - nextCells.length) <= 1
      ) {
        flushTextBuffer()

        // 解析列对齐方式
        const alignments = nextCells.map(c => {
          const trimmed = c.trim()
          if (trimmed.startsWith(':') && trimmed.endsWith(':')) return 'center'
          if (trimmed.endsWith(':')) return 'right'
          if (trimmed.startsWith(':')) return 'left'
          return ''
        })

        const colCount = Math.max(headerCells.length, nextCells.length)
        const theadThs = headerCells.map((cell, cIdx) => {
          const align = alignments[cIdx] || ''
          const styleAttr = align ? ` style="text-align: ${align}"` : ''
          const alignClass = align ? ` align-${align}` : ''
          return `<th class="chat-flow-th${alignClass}"${styleAttr}>${cell}</th>`
        })
        const theadHtml = `<thead><tr>${theadThs.join('')}</tr></thead>`

        // 收集后续数据行
        i += 2
        const tbodyRows: string[] = []
        while (i < lines.length) {
          const dataLine = lines[i]
          const trimmedData = dataLine.trim()
          // 遇到空行、标题、列表项或不含竖线的行，表格结束
          if (
            !trimmedData ||
            !trimmedData.includes('|') ||
            /^<h[34]\b/.test(trimmedData) ||
            /^[*-]\s/.test(trimmedData) ||
            /^\d+[.)]\s/.test(trimmedData)
          ) {
            break
          }
          const rowCells = splitTableRow(dataLine)
          if (rowCells.length === 0 || isTableDelimiter(rowCells)) {
            break
          }
          const tds: string[] = []
          for (let cIdx = 0; cIdx < colCount; cIdx++) {
            const cell = rowCells[cIdx] !== undefined ? rowCells[cIdx] : ''
            const align = alignments[cIdx] || ''
            const styleAttr = align ? ` style="text-align: ${align}"` : ''
            const alignClass = align ? ` align-${align}` : ''
            tds.push(`<td class="chat-flow-td${alignClass}"${styleAttr}>${cell}</td>`)
          }
          tbodyRows.push(`<tr>${tds.join('')}</tr>`)
          i++
        }

        const tbodyHtml = `<tbody>${tbodyRows.join('')}</tbody>`
        const tableHtml = `<div class="chat-flow-table-wrap"><table class="chat-flow-table">${theadHtml}${tbodyHtml}</table></div>`
        blocks.push(tableHtml)
        continue
      }
    }

    // 列表：按缩进嵌套
    if (parseListLine(line)) {
      flushTextBuffer()
      const list = renderList(lines, i)
      blocks.push(list.html)
      i = list.next
      continue
    }

    // 普通文本行：加入当前段落缓冲区
    textBuffer.push(line)
    i++
  }

  flushTextBuffer()
  const finalHtml = restore(blocks.join(''))

  return DOMPurify.sanitize(finalHtml, {
    ALLOWED_TAGS: [
      'p',
      'strong',
      'em',
      'del',
      'blockquote',
      'hr',
      'h3',
      'h4',
      'ul',
      'ol',
      'li',
      'code',
      'pre',
      'br',
      'a',
      'span',
      'div',
      'table',
      'thead',
      'tbody',
      'tr',
      'th',
      'td',
    ],
    ALLOWED_ATTR: ['href', 'target', 'rel', 'class', 'style', 'align', 'start'],
  })
}

/**
 * 将流式解析出的随文卡片增量合并进既有 candidates（去重保序）。
 * 流式期间每次解析都是对「已到达内容」的全量解析，需持续合并而非只取首批，
 * 否则后到的卡片不进 turn.candidates（一键全部存入/持久化会漏卡）。
 * 去重键为 URL（归一化后），无 URL 才退回标题；既有条目优先保留（保住 isAdded 等用户操作状态）。
 * 无新增时原样返回既有数组（调用方据此跳过赋值，避免渲染期反复改写状态）。
 */
/**
 * 候选去重键：以 URL 为身份（归一化去尾斜杠/大小写），无 URL 才退回标题。
 * 旧实现用 url|title：模型流式期间同一 URL 先给短标题、后补全标题时会产出两张卡，
 * 用户一键全选即写入重复书签。
 */
export function _candidateKey(c: AiCandidateBookmark): string {
  const url = (c.url || '').trim().toLowerCase().replace(/\/+$/, '')
  return url || `title:${(c.title || '').trim().toLowerCase()}`
}

export function mergeParsedCandidates(
  existing: AiCandidateBookmark[] | undefined,
  parsed: AiCandidateBookmark[]
): AiCandidateBookmark[] | undefined {
  if (!parsed.length) return existing
  const base = existing || []
  const seen = new Set(base.map((c) => _candidateKey(c)))
  const merged = [...base]
  for (const c of parsed) {
    const key = _candidateKey(c)
    if (!seen.has(key)) {
      seen.add(key)
      merged.push(c)
    }
  }
  return merged.length === base.length ? existing : merged
}

/**
 * 将整段文本按照 ```ulink-card ... ``` 切割为有序段落与卡片
 */
export function parseTurnContentSegments(
  content: string,
  categories: Category[] = [],
  attributes: CustomAttribute[] = []
): {
  segments: ChatContentSegment[]
  allCandidates: AiCandidateBookmark[]
} {
  if (!content) {
    return { segments: [], allCandidates: [] }
  }

  const segments: ChatContentSegment[] = []
  const allCandidates: AiCandidateBookmark[] = []

  const cardBlockRegex = /```ulink-card\s*([\s\S]*?)```/gi
  let lastIndex = 0
  let match: RegExpExecArray | null

  while ((match = cardBlockRegex.exec(content)) !== null) {
    // 1. 取代码块之前的普通文本
    const beforeText = content.substring(lastIndex, match.index).trim()
    if (beforeText) {
      segments.push({
        type: 'text',
        rawText: beforeText,
        html: formatLightMarkdown(beforeText),
      })
    }

    // 2. 解析代码块中的卡片 JSON
    const rawJson = match[1]?.trim()
    if (rawJson) {
      try {
        const parsed = JSON.parse(rawJson)
        const items = Array.isArray(parsed) ? parsed : [parsed]
        for (const item of items) {
          if (item && item.title && item.url) {
            const rawUrl = String(item.url).trim()
            const fixedUrl = fixUrl(rawUrl)
            // 拒绝非 http/https 协议或私有/局域网内网地址
            if (!fixedUrl || isPrivateUrl(fixedUrl)) continue

            const candidate = parseCandidateDetails(item, fixedUrl, categories, attributes)
            segments.push({
              type: 'card',
              candidate,
            })
            allCandidates.push(candidate)
          }
        }
      } catch (err) {
        console.warn('[chatStreamParser] Failed to parse inline ulink-card JSON:', err, rawJson)
      }
    }

    lastIndex = cardBlockRegex.lastIndex
  }

  // 3. 取最后一个代码块之后的文本（兼容流式生成中的未闭合卡片块）
  const remainingText = content.substring(lastIndex)
  const unclosedIdx = remainingText.indexOf('```')
  if (unclosedIdx !== -1) {
    const afterTicks = remainingText.substring(unclosedIdx)
    // 若命中未闭合的 ```ulink-card 或正在流式打出 ```u...，隐藏半截 JSON 避免闪烁暴露
    if (afterTicks.startsWith('```ulink-card') || '```ulink-card'.startsWith(afterTicks)) {
      const beforeUnclosed = remainingText.substring(0, unclosedIdx).trim()
      if (beforeUnclosed) {
        segments.push({
          type: 'text',
          rawText: beforeUnclosed,
          html: formatLightMarkdown(beforeUnclosed),
        })
      }
      // 卡片块已确定开始（不只是半截反引号）：占位，避免卡片闭合时把后文整体往下推
      if (afterTicks.startsWith('```ulink-card')) segments.push({ type: 'card-pending' })
    } else {
      const trimmed = remainingText.trim()
      if (trimmed) {
        segments.push({
          type: 'text',
          rawText: trimmed,
          html: formatLightMarkdown(trimmed),
        })
      }
    }
  } else if (remainingText.trim()) {
    segments.push({
      type: 'text',
      rawText: remainingText.trim(),
      html: formatLightMarkdown(remainingText.trim()),
    })
  }

  return { segments, allCandidates }
}

/** 网址的主机名（去 www.），用于在正文里找「提到这个网站」的位置 */
function _hostOf(url: string): string {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** 正文块是否提到了这张卡：标题（≥2 字）或主机名出现即算 */
function _mentions(text: string, c: AiCandidateBookmark): boolean {
  const hay = text.toLowerCase()
  const title = (c.title || '').trim().toLowerCase()
  if (title.length >= 2 && hay.includes(title)) return true
  const host = _hostOf(c.url)
  return !!host && hay.includes(host)
}

/** 按空行切成块（含围栏代码块的段整体不切，避免把代码拆坏） */
function _splitBlocks(raw: string): string[] {
  if (raw.includes('```')) return [raw]
  return raw.split(/\n\s*\n/).filter((b) => b.trim())
}

/**
 * 把一轮回复的分段整理成「卡片嵌在正文里」的最终形态（纯函数，便于单测）：
 * 1. 同一网站第二次及以后出现 → compact（紧凑链接），整张卡只出现一次；
 * 2. turn.candidates 里有、正文卡片块里没有的（旧会话 / 本地搜索 / 模型把卡片堆在末尾）
 *    → 找到正文里第一次提到它的段落，插在该段之后；
 * 3. 仍找不到位置的 → 标 trailing，统一放在回复末尾。
 */
export function arrangeTurnSegments(
  segments: ChatContentSegment[],
  candidates: AiCandidateBookmark[] | undefined,
): ChatContentSegment[] {
  const seen = new Set<string>()
  let out: ChatContentSegment[] = segments.map((seg) => {
    if (seg.type !== 'card') return seg
    const key = _candidateKey(seg.candidate)
    if (seen.has(key)) return { ...seg, compact: true }
    seen.add(key)
    return seg
  })

  const leftovers = (candidates || []).filter((c) => {
    const key = _candidateKey(c)
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  if (!leftovers.length) return out

  const trailing: AiCandidateBookmark[] = []
  for (const c of leftovers) {
    const segIdx = out.findIndex((seg) => seg.type === 'text' && _mentions(seg.rawText, c))
    if (segIdx < 0) {
      trailing.push(c)
      continue
    }
    const textSeg = out[segIdx] as Extract<ChatContentSegment, { type: 'text' }>
    const blocks = _splitBlocks(textSeg.rawText)
    const blockIdx = Math.max(0, blocks.findIndex((b) => _mentions(b, c)))
    const head = blocks.slice(0, blockIdx + 1).join('\n\n')
    const tail = blocks.slice(blockIdx + 1).join('\n\n')
    const replacement: ChatContentSegment[] = [
      { type: 'text', rawText: head, html: formatLightMarkdown(head) },
      { type: 'card', candidate: c },
    ]
    if (tail.trim()) replacement.push({ type: 'text', rawText: tail, html: formatLightMarkdown(tail) })
    out = [...out.slice(0, segIdx), ...replacement, ...out.slice(segIdx + 1)]
  }
  for (const c of trailing) out.push({ type: 'card', candidate: c, trailing: true })
  return out
}
