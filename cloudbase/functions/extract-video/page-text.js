/**
 * page-text — 网页字节 → 供 AI 阅读的纯文本
 *
 * 输出沿用原先前端解析的格式（Title: / Description: / 正文）。
 * 用一次线性扫描而不是整页正则：恶意页面里大量不闭合的标签会让正则退化成平方级。
 */

// 旧客户端不传长度。按 UTF-16 字符数与客户端 slice 保持一致。
const MAX_CHARS = 30000
/** 这些元素连内容一起丢掉 */
const SKIP = new Set(['script', 'style', 'noscript', 'template', 'svg', 'iframe', 'nav', 'footer', 'aside', 'select'])
/** 直接在原文上找闭合标签。不能先整页转小写再用其下标：「İ」转小写会变长，后面的位置全部错开 */
const CLOSERS = new Map([...SKIP, 'title'].map((name) => [name, new RegExp('</' + name, 'gi')]))
function findCloser(html, name, from) {
  const re = CLOSERS.get(name)
  re.lastIndex = from
  const m = re.exec(html)
  return m ? m.index : -1
}
/** 这些标签前后换行 */
const BLOCK = new Set(['p', 'div', 'br', 'li', 'ul', 'ol', 'tr', 'table', 'section', 'article', 'main', 'header', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'blockquote', 'pre', 'dt', 'dd'])
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', middot: '·', mdash: '—', ndash: '–', hellip: '…', copy: '©' }

function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,8});/gi, (all, name) => {
    if (name[0] !== '#') return ENTITIES[name.toLowerCase()] ?? all
    const code = name[1] === 'x' || name[1] === 'X' ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : all
  })
}

/** 按响应头或页面声明的编码解码（国内仍有 GBK 站点） */
function decodeBody(body, type) {
  const declared = /charset=["']?([\w-]+)/i.exec(type || '') ||
    /<meta[^>]{0,200}?charset=["']?([\w-]+)/i.exec(body.subarray(0, 4096).toString('latin1'))
  try {
    return new TextDecoder(declared ? declared[1] : 'utf-8').decode(body)
  } catch {
    return new TextDecoder().decode(body)
  }
}

function attr(tag, name) {
  const m = new RegExp('\\s' + name + '\\s*=\\s*(?:"([^"]*)"|\'([^\']*)\'|([^\\s"\'>]+))', 'i').exec(tag)
  return m ? (m[1] ?? m[2] ?? m[3] ?? '') : ''
}

const tidy = (text) => decodeEntities(text).replace(/\s+/g, ' ').trim()

function parseHtml(html) {
  const out = []
  let title = ''
  let ogTitle = ''
  let description = ''
  let i = 0
  while (i < html.length) {
    const open = html.indexOf('<', i)
    if (open < 0) { out.push(html.slice(i)); break }
    out.push(html.slice(i, open))
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4)
      if (end < 0) break
      i = end + 3
      continue
    }
    const head = /^<(\/?)([a-z][a-z0-9-]*)/i.exec(html.slice(open, open + 40))
    if (!head && !/^<[!?/]/.test(html.slice(open, open + 2))) {
      out.push('<') // 正文里的小于号
      i = open + 1
      continue
    }
    const close = html.indexOf('>', open)
    if (close < 0) break
    i = close + 1
    if (!head) continue
    const closing = head[1] === '/'
    const name = head[2].toLowerCase()
    if (name === 'meta') {
      const tag = html.slice(open, close)
      const key = (attr(tag, 'name') || attr(tag, 'property')).toLowerCase()
      if (key === 'og:title' && !ogTitle) ogTitle = tidy(attr(tag, 'content'))
      if ((key === 'description' || key === 'og:description') && !description) description = tidy(attr(tag, 'content'))
      continue
    }
    if (!closing && (SKIP.has(name) || name === 'title') && html[close - 1] !== '/') {
      const end = findCloser(html, name, i)
      const inner = html.slice(i, end < 0 ? html.length : end)
      if (name === 'title' && !title) title = tidy(inner)
      if (end < 0) break
      const after = html.indexOf('>', end)
      i = after < 0 ? html.length : after + 1
      out.push(' ')
      continue
    }
    out.push(BLOCK.has(name) ? '\n' : ' ')
  }
  const text = decodeEntities(out.join(''))
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
  return { title: ogTitle || title, description, text }
}

/** 返回拼好的文本；页面里没有任何可读内容时返回 '' */
function pageToText({ url, type, body }, requested) {
  const limit = Number.isSafeInteger(requested) && requested > 0 ? Math.min(requested, MAX_CHARS) : MAX_CHARS
  const source = decodeBody(body, type)
  const isHtml = /html/i.test(type) || (!type && /<(!doctype|html|head|body)/i.test(source.slice(0, 1000)))
  const page = isHtml ? parseHtml(source) : { title: '', description: '', text: source.trim() }
  if (!page.title && !page.description && !page.text) return ''
  return [
    page.title && 'Title: ' + page.title.slice(0, 300),
    'URL Source: ' + url,
    page.description && 'Description: ' + page.description.slice(0, 500),
    'Markdown Content:\n' + page.text,
  ].filter(Boolean).join('\n\n').slice(0, limit).replace(/[\uD800-\uDBFF]$/, '')
}

module.exports = { pageToText, parseHtml, decodeBody, MAX_CHARS }
