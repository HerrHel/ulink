/**
 * searchCore/text.ts — 检索核心的纯文本工具（主线程 / Web Worker 共用）
 *
 * 约束：本目录（src/lib/searchCore/）下的模块必须是「纯函数 + 纯数据」，不得引入
 * Vue / Pinia / DOM / localStorage / utils.ts（后者会连带 DOMPurify、toast），
 * 否则 search.worker.ts 打包时会把这些拖进 Worker 分包，或在 Worker 里直接崩。
 */

/** 停用词表（中英常见虚词、助词、连词）—— 原 localRAG.ts 迁移，语义不变 */
export const STOP_WORDS = new Set([
  '的', '了', '和', '是', '就', '都', '而', '及', '与', '着',
  '或', '一个', '没有', '我们', '你们', '他们', '这个', '那个',
  '自己', '之', '在', '上', '下', '里', '到', '去', '把', '被',
  '让', '给', '但', '但是', '如果', '虽然', '因为', '所以',
  '找', '搜', '帮我', '我想', '请问', '有没有', '推荐', '相关',
  'a', 'an', 'the', 'and', 'or', 'in', 'on', 'at', 'to', 'for',
  'of', 'with', 'by', 'from', 'as', 'is', 'are', 'was', 'were',
  'it', 'its', 'this', 'that', 'these', 'those', 'how', 'what',
])

/** 清除富文本 HTML 标签并保留可读换行与文本（原 localRAG.htmlToPlainText） */
export function htmlToPlainText(html?: string): string {
  if (!html) return ''
  return html
    .replace(/<style[^>]*>[\s\S]*?<\/style>/gi, '')
    .replace(/<script[^>]*>[\s\S]*?<\/script>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r/g, '')
    .replace(/\n\s*\n+/g, '\n')
    .trim()
}

/**
 * 轻量中英混合分词器（RAG / 图谱用，原 localRAG.tokenizeText）：
 * - 英文/数字：按非字母数字切分，转小写；
 * - CJK：双字滑窗 2-gram（仅 1 个汉字时保留单字）；
 * - 滤除单字符与停用词。
 */
export function tokenizeText(text: string): string[] {
  if (!text) return []
  const clean = text.toLowerCase()
  const tokens: string[] = []
  const latinMatches = clean.match(/[a-z0-9_\-.]{2,}/g)
  if (latinMatches) {
    for (const word of latinMatches) {
      if (!STOP_WORDS.has(word)) tokens.push(word)
    }
  }
  const cjkChars = clean.match(/[一-龥]/g)
  if (cjkChars && cjkChars.length >= 2) {
    for (let i = 0; i < cjkChars.length - 1; i++) {
      const gram = cjkChars[i] + cjkChars[i + 1]
      if (!STOP_WORDS.has(gram)) tokens.push(gram)
    }
  } else if (cjkChars && cjkChars.length === 1) {
    tokens.push(cjkChars[0])
  }
  return tokens
}

/** 不依赖 utils.ts 的域名提取（与 utils.domain 对合法 URL 的结果一致；非法串原样返回） */
export function hostOf(url: string): string {
  if (!url) return ''
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    return url
  }
}

const CJK_RE = /[㐀-鿿]/

export function isCJK(ch: string): boolean {
  return CJK_RE.test(ch)
}

/** 字符串的去重 gram：长度 1 用单字，≥2 用全部 bigram（倒排索引与查询共用同一切法） */
export function queryGrams(term: string): string[] {
  if (term.length <= 1) return term ? [term] : []
  const out = new Set<string>()
  for (let i = 0; i < term.length - 1; i++) out.add(term.slice(i, i + 2))
  return [...out]
}

/** 把一个字段的全部 unigram + bigram 加入集合（空白不成 gram，避免跨词噪声） */
export function addFieldGrams(field: string, into: Set<string>): void {
  for (let i = 0; i < field.length; i++) {
    const c = field[i]
    if (c === ' ' || c === '\n' || c === '\t') continue
    into.add(c)
    const n = field[i + 1]
    if (n !== undefined && n !== ' ' && n !== '\n' && n !== '\t') into.add(c + n)
  }
}

/** pinyin-pro `pinyin(text, { toneType:'none', type:'array' })` 的最小签名 */
export type PinyinArrayFn = (text: string, opts: { toneType: 'none'; type: 'array' }) => string[]

export interface PinyinField {
  /** 全拼串（小写，汉字转拼音，字母数字原样保留，空白去掉） */
  full: string
  /** 首字母串（汉字取首字母，字母数字原样保留） */
  ini: string
  /** full[i] 来自原文第几个字符（用于拼音命中时回映射高亮） */
  fullMap: number[]
  iniMap: number[]
}

const EMPTY_PY: PinyinField = { full: '', ini: '', fullMap: [], iniMap: [] }

/**
 * 计算字段拼音（全拼 + 首字母 + 回映射表）。
 * 整串调用一次 pinyin-pro 以保留多音字上下文（重庆 → chongqing）；
 * 若返回长度与原文对不上（代理对/emoji 等），退化为逐汉字单独转换。
 * 无汉字的字段直接返回空（拼音字段与原字段相同时没必要重复索引）。
 */
export function buildPinyinField(text: string, py: PinyinArrayFn | null, maxLen = Infinity): PinyinField {
  if (!text || !py || !CJK_RE.test(text)) return EMPTY_PY
  const src = text.length > maxLen ? text.slice(0, maxLen) : text
  let arr: string[]
  try {
    arr = py(src, { toneType: 'none', type: 'array' })
  } catch {
    return EMPTY_PY
  }
  const aligned = arr.length === src.length
  let full = ''
  let ini = ''
  const fullMap: number[] = []
  const iniMap: number[] = []
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (ch === ' ' || ch === '\n' || ch === '\t') continue
    if (CJK_RE.test(ch)) {
      let s = aligned ? arr[i] : ''
      if (!aligned) {
        try { s = py(ch, { toneType: 'none', type: 'array' })[0] || '' } catch { s = '' }
      }
      s = (s || '').toLowerCase()
      if (!s || s === ch) continue
      for (let k = 0; k < s.length; k++) { full += s[k]; fullMap.push(i) }
      ini += s[0]; iniMap.push(i)
    } else {
      const lc = ch.toLowerCase()
      if (lc.length !== 1) continue
      full += lc; fullMap.push(i)
      ini += lc; iniMap.push(i)
    }
  }
  return { full, ini, fullMap, iniMap }
}

/** 把 [start,end] 闭区间列表合并成不重叠升序区间 */
export function mergeRanges(ranges: Array<[number, number]>): Array<[number, number]> {
  if (ranges.length <= 1) return ranges
  const sorted = ranges.slice().sort((a, b) => a[0] - b[0])
  const out: Array<[number, number]> = [sorted[0]]
  for (let i = 1; i < sorted.length; i++) {
    const last = out[out.length - 1]
    const cur = sorted[i]
    if (cur[0] <= last[1] + 1) last[1] = Math.max(last[1], cur[1])
    else out.push(cur)
  }
  return out
}
