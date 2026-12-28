/**
 * importParse.ts — 导入格式解析纯函数（从 composables/domain/useDataIO.ts 抽取）
 *
 * detectFormat / resolveCsvColumns / parseCSV / parseRaindropJSON / parseBookmarkHTML /
 * validateImportData 全部为无副作用纯函数（仅依赖浏览器 DOMParser 与 newBookmarkId），
 * 抽离后便于单测直测与 useDataIO.ts 瘦身（TECH_DEBT A 类：格式解析 vs 持久化写入分离）。
 */
import { CAT_UNCATEGORIZED } from '../config/constants.js'
import { newBookmarkId } from './newId.js'
import { AppDataSchema } from '../schemas.js'
import type { Bookmark } from '../types.js'

export interface CsvColumns {
  titleIdx: number
  urlIdx: number
  tagsIdx: number
  notesIdx: number
  categoryIdx: number
  iconIdx: number
  createdAtIdx: number
}

/** CSV 分类列合成的稳定 id 前缀（导入时由 useDataIO 转为真实分类） */
export const CSV_CATEGORY_PREFIX = 'csvcat:'

/** 导入标签的属性 id 前缀，后接规范化的标签名（空格折成下划线、小写） */
export const IMPORT_TAG_PREFIX = 'tag_'

/** 标签属性 id → 文件里的原始写法：id 会丢掉大小写与空格，建标签时要用原名显示 */
const importTagNames = new Map<string, string>()

/** 标签名 → 属性 id，顺带记下原名供 importedTagName 取回 */
export function tagAttrId(tag: string): string {
  const id = IMPORT_TAG_PREFIX + tag.replace(/\s+/g, '_').toLowerCase()
  importTagNames.set(id, tag.replace(/\s+/g, ' ').trim())
  return id
}

/** 导入标签的显示名；没有记录时退回去掉前缀的 id */
export function importedTagName(id: string): string {
  return importTagNames.get(id) || id.slice(IMPORT_TAG_PREFIX.length)
}

/**
 * CSV 表头列定位：alias → kind 表驱动。
 * 原实现每个字段一次线性 findIndex（4 次扫描 + 重复别名判定），
 * 改为单次遍历构建 alias→kind map，O(n) 一次定位四类列下标。
 * 抽成纯函数便于单测。
 */
const CSV_COLUMN_ALIASES: Record<string, 'title' | 'url' | 'tags' | 'notes' | 'category' | 'icon' | 'createdAt'> = {
  title: 'title', name: 'title',
  url: 'url', link: 'url', href: 'url',
  tags: 'tags', tag: 'tags', labels: 'tags',
  notes: 'notes', description: 'notes', excerpt: 'notes',
  category: 'category', categoryname: 'category', collection: 'category',
  icon: 'icon', favicon: 'icon',
  createdat: 'createdAt', created: 'createdAt', adddate: 'createdAt',
}

export function detectFormat(filename: string, content: string): 'json' | 'html' | 'csv' | null {
  const ext = filename.toLowerCase().split('.').pop()
  if (ext === 'json') return 'json'
  if (ext === 'html' || ext === 'htm') return 'html'
  if (ext === 'csv') return 'csv'
  // 按内容推断
  const trimmed = content.trimStart()
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) return 'json'
  if (trimmed.startsWith('<')) return 'html'
  return null
}

export function resolveCsvColumns(headers: string[]): CsvColumns {
  const idx: Record<'title' | 'url' | 'tags' | 'notes' | 'category' | 'icon' | 'createdAt', number> = {
    title: -1, url: -1, tags: -1, notes: -1, category: -1, icon: -1, createdAt: -1,
  }
  for (let i = 0; i < headers.length; i++) {
    const kind = CSV_COLUMN_ALIASES[headers[i]]
    if (kind && idx[kind] < 0) idx[kind] = i
  }
  return {
    titleIdx: idx.title,
    urlIdx: idx.url,
    tagsIdx: idx.tags,
    notesIdx: idx.notes,
    categoryIdx: idx.category,
    iconIdx: idx.icon,
    createdAtIdx: idx.createdAt,
  }
}

/** 表格软件会把 = + - @ 开头的单元格当公式执行，导出时前面加一个单引号，导入时去掉 */
export const escapeCsvFormula = (s: string) => /^'*[=+\-@\t\r]/.test(s) ? `'${s}` : s
const unescapeCsvFormula = (s: string) => /^'+[=+\-@\t\r]/.test(s) ? s.slice(1) : s

/** 多个标签放进一个单元格；标签名里的分隔符用反斜杠转义，免得导回时被拆开 */
export const joinCsvTags = (tags: string[]) => tags.map(tag => tag.replace(/[\\;|,]/g, '\\$&')).join(',')
const splitCsvTags = (cell: string) =>
  (cell.match(/(?:\\[\\;|,]|[^;|,])+/g) || []).map(tag => tag.replace(/\\([\\;|,])/g, '$1'))

/**
 * 导入文件的字节转文字。Excel 存出的 CSV 常是 GBK 或 UTF-16，按 UTF-8 读会乱码：
 * 有 BOM 按 BOM；否则依次严格尝试 UTF-8、GB18030，都不行按西欧编码。
 */
export function decodeImportBytes(buffer: ArrayBuffer): string {
  const head = new Uint8Array(buffer.slice(0, 3))
  if (head[0] === 0xFF && head[1] === 0xFE) return new TextDecoder('utf-16le').decode(buffer)
  if (head[0] === 0xFE && head[1] === 0xFF) return new TextDecoder('utf-16be').decode(buffer)
  if (head[0] === 0xEF && head[1] === 0xBB && head[2] === 0xBF) return new TextDecoder().decode(buffer)
  for (const encoding of ['utf-8', 'gb18030']) {
    try { return new TextDecoder(encoding, { fatal: true }).decode(buffer) } catch { /* 换下一种 */ }
  }
  return new TextDecoder('windows-1252').decode(buffer)
}

export function parseCSV(text: string): Bookmark[] {
  if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1)
  const bookmarks: Bookmark[] = []
  const lines: string[][] = []
  let row: string[] = []
  let field = ''
  let inQuotes = false
  let i = 0

  while (i < text.length) {
    const ch = text[i]
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') { field += '"'; i += 2; continue }
        inQuotes = false; i++; continue
      }
      field += ch; i++
    } else {
      if (ch === '"') { inQuotes = true; i++; continue }
      if (ch === ',') { row.push(field.trim()); field = ''; i++; continue }
      if (ch === '\r' || ch === '\n') {
        row.push(field.trim()); field = ''
        if (row.some(f => f.length > 0)) lines.push(row)
        row = []
        if (ch === '\r' && i + 1 < text.length && text[i + 1] === '\n') i++
        i++; continue
      }
      field += ch; i++
    }
  }
  if (field || row.length) { row.push(field.trim()); if (row.some(f => f.length > 0)) lines.push(row) }

  if (lines.length < 2) return []
  for (const cells of lines) cells.forEach((cell, i) => { cells[i] = unescapeCsvFormula(cell) })

  // 表头解析：alias → kind 表驱动，单次构建 idx，替代原地多次线性查找
  const { titleIdx, urlIdx, tagsIdx, notesIdx, categoryIdx, iconIdx, createdAtIdx } =
    resolveCsvColumns(lines[0].map(h => h.toLowerCase().replace(/[^a-z0-9]/g, '')))
  if (urlIdx < 0) return []

  const now = Date.now()
  for (let r = 1; r < lines.length; r++) {
    const cols = lines[r]
    const url = (cols[urlIdx] || '').trim()
    if (!url || !url.includes('.')) continue
    const title = titleIdx >= 0 ? (cols[titleIdx] || '').trim() : url
    if (!title) continue
    const tags = tagsIdx >= 0 ? (cols[tagsIdx] || '').trim() : ''
    const notes = notesIdx >= 0 ? (cols[notesIdx] || '').trim() : ''
    const categoryName = categoryIdx >= 0 ? (cols[categoryIdx] || '').trim() : ''
    const icon = iconIdx >= 0 ? (cols[iconIdx] || '').trim() : ''
    const createdRaw = createdAtIdx >= 0 ? (cols[createdAtIdx] || '').trim() : ''
    const createdMs = createdRaw ? Date.parse(createdRaw) : NaN
    const attributes: Record<string, boolean> = {}
    if (tags) {
      for (const t of splitCsvTags(tags)) {
        const tag = t.trim()
        if (tag) attributes[tagAttrId(tag)] = true
      }
    }
    bookmarks.push({
      id: newBookmarkId(r),
      title, url,
      username: '', password: '',
      notes, icon,
      // 合成 id：importData 会按名称复用已有分类或创建同名分类后再落库
      categoryId: categoryName ? CSV_CATEGORY_PREFIX + encodeURIComponent(categoryName) : CAT_UNCATEGORIZED,
      parentId: null,
      order: r - 1,
      useCount: 0,
      attributes,
      isExpanded: false,
      createdAt: Number.isFinite(createdMs) ? createdMs : now,
      updatedAt: now,
    })
  }
  return bookmarks
}

// ── Raindrop.io JSON 解析器 ──

// 导出供单测覆盖坏 tags 的防御性解析（仍以 _ 风格名为私有约定）
export function parseRaindropJSON(data: unknown): Bookmark[] {
  // Raindrop.io 导出格式：{ items: [{ title, link, tags, excerpt, cover, ... }] }
  const d = data as Record<string, unknown> | unknown[]
  const items = Array.isArray(d) ? d : (d as Record<string, unknown>)?.items ?? d
  if (!Array.isArray(items)) return []
  const now = Date.now()
  return items.filter((item: unknown) => { const r = item as Record<string, unknown>; return r.link || r.url }).map((item: unknown, i: number) => {
    const r = item as Record<string, unknown>
    return {
    id: newBookmarkId(i),
    title: (r.title as string) || (r.link as string) || '',
    url: (r.link as string) || (r.url as string) || '',
    notes: (r.excerpt as string) || (r.note as string) || '',
    icon: (r.cover as string) || '',
    categoryId: (r.collection as Record<string, unknown>)?.$id ? 'rd_' + (r.collection as Record<string, unknown>).$id : CAT_UNCATEGORIZED,
    attributes: Array.isArray(r.tags)
      // 元素可能非 string（Raindrop 偶有 number/对象 tags），.replace 会抛
      // TypeError 被外层 importData catch 吞掉致整批导入失败、后续合法项全丢。
      // 先 filter 出 string 元素再 map，单条坏数据不影响其它项。
      ? Object.fromEntries((r.tags as unknown[]).filter((t): t is string => typeof t === 'string' && !!t.trim()).map((t) => [tagAttrId(t), true]))
      : {},
    createdAt: (() => {
      const ms = r.created ? new Date(r.created as string).getTime() : NaN
      return Number.isFinite(ms) ? ms : now
    })(),
    updatedAt: (() => {
      const ms = r.lastUpdate ? new Date(r.lastUpdate as string).getTime() : NaN
      return Number.isFinite(ms) ? ms : now
    })(),
    username: '', password: '', parentId: null, order: i, useCount: 0, isExpanded: false,
  }})
}

// ── 浏览器书签 HTML 解析器（Netscape Bookmark 格式）──

/**
 * 浏览器自带的根文件夹名（小写比较），只在文件最外层生效：它们不是用户自己的归类，不建成分类。
 * 「未分类」是与链导出 HTML 时给未分类书签写的文件夹名，再导入时应回到未分类。
 */
const ROOT_FOLDER_NAMES = new Set([
  // Chrome / Edge
  '书签栏', '其他书签', '移动设备书签', '收藏夹栏', '其他收藏夹', '移动收藏夹', '收藏夹',
  'bookmarks bar', 'other bookmarks', 'mobile bookmarks', 'favorites bar', 'other favorites', 'mobile favorites',
  // Firefox
  '书签工具栏', '书签菜单', '移动书签', 'bookmarks toolbar', 'bookmarks menu',
  // Safari
  '个人收藏', 'favorites',
  '未分类', 'uncategorized',
])

/** 与扩展读浏览器书签时的截断一致（panel-bridge.js flattenBookmarkTree） */
const FOLDER_NAME_MAX = 100

/**
 * 遍历位置。文件夹归属规则与扩展的 flattenBookmarkTree 一致：
 * 用户的第一层文件夹决定归属，更深的逐层记进 subs；直接放在根文件夹里的书签 name 为空。
 */
interface FolderCtx {
  /** top = 文件最外层；root = 浏览器根文件夹内；inside = 已进入用户文件夹 */
  at: 'top' | 'root' | 'inside'
  name: string
  /** 第一层以下逐层的子文件夹名，由外到内 */
  subs: string[]
}

function enterFolder(ctx: FolderCtx, h3: Element): FolderCtx {
  const name = (h3.textContent || '').trim()
  if (ctx.at === 'inside') {
    const sub = name.slice(0, FOLDER_NAME_MAX).trim()
    // 与所属文件夹或上层同名的不重复记
    const same = [ctx.name, ...ctx.subs].some(x => x.toLowerCase() === sub.toLowerCase())
    return !sub || same ? ctx : { ...ctx, subs: [...ctx.subs, sub] }
  }
  const isRoot = ctx.at === 'top' && (
    h3.getAttribute('personal_toolbar_folder') === 'true'
    || h3.getAttribute('unfiled_bookmarks_folder') === 'true'
    || ROOT_FOLDER_NAMES.has(name.toLowerCase())
  )
  return isRoot ? { at: 'root', name: '', subs: [] } : { at: 'inside', name: name.slice(0, FOLDER_NAME_MAX).trim(), subs: [] }
}

export interface ParsedBookmarkHTML {
  bookmarks: Bookmark[]
  /** 与 bookmarks 一一对应：所在的第一层文件夹名，不在用户文件夹里的为空串 */
  folders: string[]
  /** 与 bookmarks 一一对应：第一层以下逐层的子文件夹名 */
  subfolders: string[][]
}

export function parseBookmarkHTML(html: string): Bookmark[] {
  return parseBookmarkHTMLWithFolders(html).bookmarks
}

/** 解析书签并带出各自所在的文件夹；书签本身一律先放未分类，是否按文件夹分类由调用方决定 */
export function parseBookmarkHTMLWithFolders(html: string): ParsedBookmarkHTML {
  const parser = new DOMParser()
  const doc = parser.parseFromString(html, 'text/html')
  const bookmarks: Bookmark[] = []
  const folders: string[] = []
  const subfolders: string[][] = []
  // 最近一条解析出的书签：Netscape 格式的 <DD> 描述是 <DT><A> 的兄弟节点，
  // 靠它把导出时写入的 notes 原样收回（此前 <DD> 被完全忽略，自导出再导入丢笔记）。
  let lastBookmark: Bookmark | null = null
  const now = Date.now()

  /**
   * 文件夹的 <H3> 与它的内容 <DL> 不一定同级：带 <DD> 描述时 <DL> 会落进后面的 <DD> 里。
   * 所以遇到 <H3> 先记下「接下来的 <DL> 属于谁」，内容还没出现就把它返回给上一层继续等。
   */
  function walk(nodes: NodeList, ctx: FolderCtx): FolderCtx {
    let next = ctx
    for (const node of Array.from(nodes)) {
      if (!(node instanceof HTMLElement)) continue
      const tag = node.tagName.toUpperCase()

      if (tag === 'DL') {
        walk(node.childNodes, next)
        next = ctx
      } else if (tag === 'DT') {
        const h3 = node.querySelector('h3')
        const a = node.querySelector(':scope > a')

        if (h3) {
          // 文件夹只决定遍历层级：名字不写进备注（旧实现写 `[文件夹名]`，
          // 导入后每张卡片都带「[其他书签]」这类噪声，备注应只描述网站本身）
          lastBookmark = null
          next = walk(node.childNodes, ctx)
        } else if (a) {
          next = ctx
          const href = a.getAttribute('href')
          if (!href || href.startsWith('javascript:') || href.startsWith('data:')) continue
          const title = (a.textContent || '').trim() || href
          const addDate = parseInt(a.getAttribute('add_date') || '0', 10) || 0
          const icon = a.getAttribute('icon') || ''
          // 收回导出写入的 TAGS（逗号分隔，tag 名去除首尾空白）为 attributes
          const attributes: Record<string, boolean> = {}
          const tagsRaw = a.getAttribute('tags') || ''
          if (tagsRaw.trim()) {
            for (const rawTag of tagsRaw.split(',')) {
              const tag = rawTag.trim()
              if (tag) attributes[tagAttrId(tag)] = true
            }
          }
          const bm: Bookmark = {
            id: newBookmarkId(bookmarks.length),
            title, url: href,
            username: '', password: '',
            notes: '',
            icon: icon || '',
            categoryId: CAT_UNCATEGORIZED,
            parentId: null,
            order: bookmarks.length,
            useCount: 0,
            attributes,
            isExpanded: false,
            // Netscape ADD_DATE 规范是 Unix 秒；个别导出器可能写毫秒。
            // 阈值歧义修正：>= 1e12（13 位，JS Date.now() 量级）算毫秒原样采用；
            // < 1e12 一律按秒 × 1000 归一到毫秒（应用内部 createdAt 是毫秒语义，见导出侧 /1000）。
            // 旧实现 > 1e9 原样用，会把 Chrome 10 位秒（如 1630000000=2021-08 秒）当毫秒存 →
            // 时间显示回到 1970，且与导出侧 Math.floor(createdAt/1000) round-trip 失效。
            createdAt: addDate >= 1e12 ? addDate : addDate > 0 ? addDate * 1000 : now,
            updatedAt: now,
          }
          bookmarks.push(bm)
          folders.push(ctx.name)
          subfolders.push(ctx.subs)
          lastBookmark = bm
        }
      } else if (tag === 'DD') {
        // 描述节点：收回导出时写入的原笔记正文。<DD> 常不闭合，HTML 解析会把
        // 紧随的 <DL>（文件夹内容）收成它的子节点：描述只取自身文本节点，
        // 子元素继续遍历，否则带描述的文件夹里的书签会整夹丢失
        const desc = Array.from(node.childNodes)
          .filter(n => n.nodeType === Node.TEXT_NODE)
          .map(n => n.textContent || '').join('').trim()
        if (lastBookmark && desc) lastBookmark.notes = desc
        walk(node.childNodes, next)
        if (node.querySelector(':scope > dl')) next = ctx
      } else if (tag === 'H3') {
        // 其后的 <DD> 属于文件夹描述，不归上一条书签
        lastBookmark = null
        next = enterFolder(ctx, node)
      }
    }
    return next
  }

  walk(doc.body.childNodes, { at: 'top', name: '', subs: [] })
  return { bookmarks, folders, subfolders }
}

// ── LinkVault 原生 JSON 验证 ──

export function validateImportData(data: unknown): string | null {
  const result = AppDataSchema.safeParse(data)
  if (!result.success) {
    const first = result.error.issues[0]
    if (!first) return '数据格式错误'
    const detail = first.code === 'invalid_type' ? `应为 ${first.expected}` : first.message
    return `数据格式错误 (${first.path.join('.')}: ${detail})`
  }
  return null
}
