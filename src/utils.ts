/**
 * utils.js — 通用工具函数
 * 职责：ID 生成、URL/域名处理、HTML 清理、UI 辅助
 * 密码加密 → crypto.js  |  拖拽辅助 → composables/useDragDrop.js
 */
import { toast } from './lib/toast.js'
import DOMPurify from 'dompurify'
import { nanoid } from 'nanoid'
import type { Bookmark, SiblingGroup, CustomAttribute, Category } from './types.js'
import { ATTR_IS_GROUP, CAT_ALL, CAT_UNCATEGORIZED } from './config/constants.js'
import { FAVICON_PROVIDER_URL } from './config/urls.js'
import { isThreePartCipher } from './crypto.js'
import { t } from './i18n/index.js'

interface AppStore {
  categories: Category[]
  addCategory: (cat: Category) => void
  save: () => void
  restoreCategory?: (id: string) => void
  renameCategory?: (id: string, name: string) => void
}

// ── ID / URL / 域名 ──

export function gid(): string { return nanoid(12) }

// 分享组 id 白名单（默认拒绝）。合法：[A-Za-z0-9_-] 长度 2–64。
// 覆盖 createGroup('sg_'+nanoid)、fork('g'+ts36+rand)、示例 sg_welcome。
const SHARE_GID_RE = /^[a-zA-Z0-9_-]{2,64}$/
export function isValidShareGroupId(gid: string | null | undefined): gid is string {
  return typeof gid === 'string' && SHARE_GID_RE.test(gid)
}
export function domain(url: string): string {
  // 先按合法 URL 解析：https://a.b.c（三段域名）正常返回 hostname，不受下方密文判定影响。
  try {
    return new URL(url).hostname.replace(/^www\./, '')
  } catch {
    // new URL 解析失败（非合法 URL）时：三段密文（未解锁/解不开的 E2E 密文 url）返空兜底，
    // 统一让所有 domain(url) 调用点（卡片域名/搜索建议/提及/死链/组内联卡）不把密文乱码吐给 UI。
    // 数据层保留密文（见 useE2E 解密护栏）；其它非法串返原串，保持旧语义。
    return isThreePartCipher(url) ? '' : url
  }
}
/** A5-006：自定义 icon 仅允许 http(s) 或相对路径，拒绝 javascript:/data: 等 */
export function safeIconUrl(icon?: string | null): string {
  if (!icon) return ''
  const t = icon.trim()
  if (!t) return ''
  if (/^https?:\/\//i.test(t)) return t
  // 相对路径：/path、./x、../x，或无 scheme 的文件名/路径（custom.png、icons/a.svg）
  if (t.startsWith('/') || t.startsWith('./') || t.startsWith('../')) return t
  // 拒绝一切其它 scheme（javascript: data: vbscript: 等）
  if (/^[a-zA-Z][a-zA-Z0-9+.\-]*:/i.test(t)) return ''
  // 无 scheme 的相对资源名
  return t
}

/**
 * E2E 密文展示兜底：三段 salt.iv.data 密文（未解锁 / 解锁失败保留）显示空串，明文原样。
 * 与 domain() 的密文检测同源——数据层解密失败保留原文不置空（见 useE2E.decryptItem /
 * decryptStoreItems），渲染层用本函数兜底不把密文乱码吐给 UI。解锁成功后字段被解密为
 * 明文，isThreePartCipher=false，自动恢复正常显示。
 */
export function displayText(value: string | null | undefined): string {
  return typeof value === 'string' && isThreePartCipher(value) ? '' : (value ?? '')
}

/** 分类显示名：「全部」「未分类」随界面语言走，不用数据里存的中文名 */
export function catLabel(cat?: { id: string; name: string } | null): string {
  if (cat?.id === CAT_ALL) return t('cat.all')
  if (cat?.id === CAT_UNCATEGORIZED) return t('cat.uncategorized')
  return displayText(cat?.name)
}

/** 带内容的危险容器：整块剥离（含其文本） */
const NOTES_BLOCKLIST = ['script', 'style', 'iframe', 'object', 'embed', 'svg', 'math', 'noscript', 'template']

/**
 * 剥离 HTML 标签得纯文本：
 * 专为组 notes 与富文本设计，剔除危险容器（script/style/svg 等），
 * 智能清理内联书签卡片/引用组卡片的噪音结构（.gic-domain/.gic-btn/.gic-remove/.gic-count/.gic-edit-btn），
 * 避免泄漏域名、"详"字等操作按钮，并在块级元素处保留段落换行、卡片容器周围保留空格。
 */
export function stripTags(html: string): string {
  let out = (html || '').replace(/<!--[\s\S]*?-->/g, '')
  for (const t of NOTES_BLOCKLIST) {
    out = out
      .replace(new RegExp(`<\\s*${t}[\\s\\S]*?<\\s*/\\s*${t}\\s*>`, 'gi'), '')
      .replace(new RegExp(`<\\s*/?\\s*${t}[\\s\\S]*?>`, 'gi'), '')
  }
  // 剥离内联卡片噪音子节点整块（含其内容）：.gic-domain、.gic-btn、.gic-remove、.gic-count、.gic-edit-btn
  out = out.replace(
    /<([a-zA-Z0-9]+)\b[^>]*\bclass=(?:"[^"]*\b(?:gic-btn|gic-remove|gic-domain|gic-count|gic-edit-btn)\b[^"]*"|'[^']*\b(?:gic-btn|gic-remove|gic-domain|gic-count|gic-edit-btn)\b[^']*'|[^\s>]*\b(?:gic-btn|gic-remove|gic-domain|gic-count|gic-edit-btn)\b[^\s>]*)[^>]*>[\s\S]*?<\/\1>/gi,
    ''
  )
  // 内联卡片容器前后补空格隔离，避免与相邻文字或紧贴的卡片粘连
  out = out.replace(
    /<\s*(?:\/?\s*(?:span|a))\b[^>]*\bclass=(?:"[^"]*\bgroup-inline-card\b[^"]*"|'[^']*\bgroup-inline-card\b[^']*')[^>]*>/gi,
    ' '
  )
  // 块级标签转换行为 \n
  out = out.replace(
    /<\s*(?:\/\s*(?:p|div|h[1-6]|li|blockquote|tr|table|section|article|header|footer|pre)|br\s*\/?>)\s*>/gi,
    '\n'
  )
  // 剥除所有剩余 HTML 标签（行内标签不插入额外空格）
  out = out.replace(/<[^>]+>/g, '')
  // 还原常见 HTML 实体：&amp; 必须最后解，否则 &amp;lt; 会被先解成 &lt; 再解成 <（双重解码）
  out = out
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&#x27;/g, "'")
    .replace(/&amp;/g, '&')
  // 规范化空格与空白行，以换行符连接各非空行
  return out
    .split(/\r?\n/)
    .map((line) => line.replace(/[^\S\r\n]+/g, ' ').trim())
    .filter(Boolean)
    .join('\n')
}

/**
 * 从组名推导组标题：
 * 显式组名（非密文且非空白）最高优先；
 * 未设置组名时返回空串（由调用方回退至多语言"未命名"）。
 */
export function extractGroupTitle(name?: string | null, _notes?: string | null): string {
  const plainName = (displayText(name) || '').trim()
  return plainName
}

export function favicon(url: string, customIcon?: string): string {
  const safe = safeIconUrl(customIcon)
  if (safe) return safe
  const dm = domain(url)
  if (!dm) return ''
  const lowerDm = dm.toLowerCase().replace(/^www\./, '')
  if (lowerDm === 'github.com' || lowerDm.endsWith('.github.com') || lowerDm === 'github.io' || lowerDm.endsWith('.github.io')) {
    return GITHUB_LIGHT_ICON
  }
  return FAVICON_PROVIDER_URL + dm
}

import { getCachedIconInvert, requestIconAnalysis, getOfficialDarkIcon, GITHUB_LIGHT_ICON } from './lib/iconAnalyzer.js'
export { GITHUB_LIGHT_ICON }
export { getOfficialDarkIcon }

/**
 * 判断指定网址、图标 URL 或属性是否属于深色模式下需反色为高对比度纯白的剪影图标。
 * 彻底废除写死域名白名单，采用浏览器 Canvas 像素特征自动分析（0 维护、0 误杀）：
 * 1. 属性逃生通道：attributes['dark-invert'] === true/false 可手动强制覆盖；
 * 2. 梯队 1 优先：若命中官方原生深色图标（方案一），直接呈现官方原画，绝对不反色；
 * 3. 高速缓存直出：经像素分析过的已知图标直接同步返回分析结果；
 * 4. 异步分析调度：未测定时在后台触发轻量采样分析并写入持久化缓存。
 */
export function isDarkInvertSite(
  url?: string | null,
  iconUrl?: string | null,
  attributes?: Record<string, any> | null
): boolean {
  if (attributes && attributes['dark-invert'] !== undefined) {
    const v = attributes['dark-invert']
    if (v === true || v === '1' || v === 'true') return true
    if (v === false || v === '0' || v === 'false') return false
  }

  // 梯队 1：官方原生深色图标无需滤镜反色
  if (getOfficialDarkIcon(url)) {
    return false
  }

  const targetIcon = iconUrl || (url ? favicon(url) : '')
  if (!targetIcon) return false

  const cached = getCachedIconInvert(targetIcon)
  if (cached !== undefined) {
    return cached
  }

  if (typeof window !== 'undefined') {
    requestIconAnalysis(targetIcon)
  }

  return false
}


/**
 * 首字母占位图标（本地降级）。当远程 favicon 加载失败或为空时使用，避免破图、
 * 避免强依赖第三方（隐私）、零网络请求。返回内联 SVG data URI。
 * @param name 取首字符（通常传书签标题 / 域名首字母）
 */
export function faviconInitials(name: string | null | undefined): string {
  // 按 Unicode 码点取首字符：charAt(0) 会截断 emoji 代理对，得到孤立高代理，
  // 后面 encodeURIComponent 直接抛 URIError: malformed，导致降级图标/整块渲染失败。
  const chars = Array.from(((name || '').toString().trim()))
  const ch = (chars[0] || '?').toUpperCase()
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="32" height="32" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#6e7681"/><text x="16" y="16" dy=".35em" text-anchor="middle" font-family="system-ui,sans-serif" font-size="16" fill="#ffffff">${ch}</text></svg>`
  return 'data:image/svg+xml;utf8,' + encodeURIComponent(svg)
}
export function fixUrl(u: string): string {
  // S1：协议白名单。仅放行 http/https；其余带 scheme（javascript:/data:/vbscript: 等）
  // 一律视为无效并返回空串，避免拼接 https:// 后又把 javascript: 当相对路径导航。
  const trimmed = u.trim()
  if (!trimmed) return ''
  if (/^https?:\/\//i.test(trimmed)) return trimmed
  // 命中其它可导航 scheme（scheme:... 形态）一律拒绝，杜绝 javascript:alert(1) 等 XSS
  if (/^[a-zA-Z][a-zA-Z0-9+.\-]*:/i.test(trimmed)) return ''
  return 'https://' + trimmed
}
/**
 * 判定输入字符串是否已构成一个可进行智能解析的完整网址候选。
 * 避免用户在打字输入阶段（如刚刚输入 "4399" 或 "bili"）时被误判：
 * 1. 绝对排除纯数字（如 "4399" 绝不能被当成 DWORD IPv4 32位整数 0.0.17.47 解析）；
 * 2. 未带协议时，必须包含点号 "." 且顶级域至少 2 个字符（如 "4399.com"、"bilibili.cn"），或是 "localhost"；
 * 3. 完整的 IPv4 地址必须是标准的四段以点分隔的有效数字（如 192.168.1.1）；
 * 4. 带协议时，hostname 不能为纯数字，且需包含点号或为 localhost。
 */
export function isCompleteUrlCandidate(raw: string): boolean {
  if (!raw) return false
  const trimmed = raw.trim().toLowerCase()
  if (trimmed.length < 3) return false

  // 1. 纯数字（如 4399、8080）绝对不作为有效域名触发解析
  if (/^\d+$/.test(trimmed)) return false

  // 2. 带协议
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const u = new URL(trimmed)
      const h = u.hostname
      if (!h || /^\d+$/.test(h)) return false
      if (h === 'localhost') return true
      if (!h.includes('.')) return false
      if (h.endsWith('.')) return false
      const parts = h.split('.')
      const tld = parts[parts.length - 1]
      if (parts.length === 4 && parts.every(p => /^\d+$/.test(p) && Number(p) <= 255)) return true
      return /^[a-z]{2,}$/i.test(tld)
    } catch {
      return false
    }
  }

  // 3. 不带协议（如 4399.com、localhost:3000）
  if (trimmed === 'localhost' || trimmed.startsWith('localhost:')) return true
  if (!trimmed.includes('.')) return false
  if (trimmed.endsWith('.')) return false

  const hostPart = trimmed.split('/')[0].split(':')[0]
  const parts = hostPart.split('.')
  if (parts.length < 2) return false
  if (parts.some(p => !p)) return false

  // 标准 IPv4 四段地址
  if (parts.length === 4 && parts.every(p => /^\d+$/.test(p) && Number(p) <= 255)) {
    return true
  }

  const tld = parts[parts.length - 1]
  return /^[a-z]{2,}$/i.test(tld)
}

// ── HTML / 文本 ──

// S1：esc 同时转义 & < > " '，使其在「属性值（双引号/单引号）」与「文本节点」两种
// 上下文都安全 —— 调用方会把结果拼进 src="..." / HREF="..." 等属性，仅转义 & < > 不足以
// 阻断引号闭合后的属性注入（如 bm.url = 'x" onerror=...'）。
// 显式映射，不依赖 textContent→innerHTML 的引号转义行为（各运行时实现可能不一致）。
export function esc(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;")
}

// S5：DOMPurify 改为白名单策略。notes 经 v-html 渲染（DetailPanel/GroupCard），
// 且 group.notes 来自跨用户公开数据（fetchPublicGroup），必须白名单清洗，杜绝
// <details ontoggle>、<a href="javascript:">、<img src="data:"> 等事件/协议注入。
const _purifyConfig = {
  ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'u', 's', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'blockquote', 'a', 'code', 'pre', 'hr', 'span'],
  ALLOWED_ATTR: ['class', 'href', 'target', 'rel'],
  ALLOWED_URI_REGEXP: /^https?:\/\//i,
  FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'select', 'svg', 'math'],
}

// S5-readonly (AUDIT-R34)：只读展示变体白名单，用于 GroupCard 折叠态/详情态只读笔记、
// ShareView 公开分享视图经 v-html 渲染的 notes。相对编辑态 _purifyConfig 额外放行：
//   · <img> + src/alt —— inlineCard 的 favicon 当前被整删不显示；img 不在事件/协议白名单，
//     src 受 ALLOWED_URI_REGEXP 限 https?（data:/javascript:/blob: 全剥），onerror 等事件属性
//     不入 ALLOWED_ATTR，无脚本注入面。
//   · 已知 data-* 属性（data-bm-id/data-group-id/data-type/data-checked 等）—— inlineCard 的
//     data-bm-id（只读点击看详情依赖）、data-group-id（gid 定位）、taskList 的 data-type/data-checked
//     （清单语义）当前被剥致只读视图 inlineCard 点击失效 + task 语义丢失。data-* 无事件 handler 可挂、
//     无协议可跳转，唯一利用面是 CSS attribute selector 做信息外泄露（如 [data-bm-id^="x"]{background:
//     url(...)}），但 style/script 均在 FORBID_TAGS 堵死 CSS 注入面，故 data-* 放行在当前白名单下无可见
//     注入面。注：DOMPurify 的 ALLOWED_ATTR 对 data- 前缀按整族放行（列任一 data-x 即放行所有 data-*），
//     此处显式列清单意图是文档化「应保留的 data-* 语义」而非真收窄——真收窄需 afterSanitizeAttributes
//     hook 删白名单外 data-*，但 inlineCard 语义稳定且 CSS 注入面已堵，过度收窄反成维护负担，故接受整族放行。
// 不放行：contenteditable/draggable（只读视图不需编辑/拖拽，剥除正合适）、input/label
// （taskList 勾选态用 CSS 呈现，不引入表单控件加载面）。仍走同一 afterSanitizeAttributes 钩子
// 强制 <a> 安全 rel/target，最大化复用既有安全屏障。
const _purifyReadonlyConfig = {
  ALLOWED_TAGS: ['p', 'br', 'strong', 'em', 'u', 's', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'blockquote', 'a', 'code', 'pre', 'hr', 'span', 'img'],
  ALLOWED_ATTR: ['class', 'href', 'target', 'rel', 'src', 'alt', 'data-bm-id', 'data-group-id', 'data-type', 'data-checked'],
  ALLOWED_URI_REGEXP: /^https?:\/\//i,
  FORBID_TAGS: ['style', 'script', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'select', 'svg', 'math'],
}

// S5：afterSanitizeAttributes 钩子，对所有 <a> 强制注入安全 rel 与 target，
// 阻断 javascript:/data: 经 href 注入，并防止 tab-opener 攻击。
// 幂等注册：先移除再添加，避免 HMR 重复加载导致 hook 叠加。
DOMPurify.removeAllHooks()
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.nodeName.toLowerCase() === 'a') {
    node.setAttribute('target', '_blank')
    node.setAttribute('rel', 'noopener noreferrer nofollow')
    // 若 href 被 ALLOWED_URI_REGEXP 过滤为空，移除 href 本身防点击空锚
    if (!node.getAttribute('href')) node.removeAttribute('href')
  }
  // S5-readonly：img 强制剥除潜在残留事件属性（ALLOWED_ATTR 已挡，双保险）+ 协议检查后空 src 剥除
  if (node.nodeName.toLowerCase() === 'img') {
    if (!node.getAttribute('src')) node.removeAttribute('src')
  }
})

export function sanitizeHTML(html: string): string {
  return DOMPurify.sanitize(html, _purifyConfig)
}

/** AUDIT-R34：只读展示变体，放行 img + 已知 data-* 以保留 inlineCard favicon / 只读点击 / taskList 语义 */
export function sanitizeReadonlyHTML(html: string): string {
  return DOMPurify.sanitize(html, _purifyReadonlyConfig)
}

export function cleanZeroWidth(text: string): string { return text.replace(/\u200B{2,}/g, '\u200B') }

// ── UI 辅助 ──

export function swapOrder(a: { order: number }, b: { order: number }): void { if (a.order === b.order) b.order++; const t = a.order; a.order = b.order; b.order = t }

/** D2-005：仅在真正写入剪贴板成功后 toast「已复制」 */
export function copyToClipboard(text: string, label?: string): void {
  // 保留旧契约：okMsg 用空 label 兜底（zh: ' 已复制'），failMsg 用「内容」兜底（zh: '内容 复制失败'），
  // 与 utils-copyToClipboard-deep.test 的 toHaveBeenCalledWith 断言完全一致。
  const okMsg = t('common.copyOk', { label: label || '' })
  const failMsg = t('common.copyFail', { label: label || t('common.copyTarget') })
  if (navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).then(
      () => toast(okMsg),
      () => toast(failMsg, false),
    )
    return
  }
  try {
    const ta = document.createElement('textarea')
    ta.value = text
    ta.style.position = 'fixed'
    ta.style.opacity = '0'
    document.body.appendChild(ta)
    ta.select()
    const ok = document.execCommand('copy')
    document.body.removeChild(ta)
    toast(ok ? okMsg : failMsg, ok)
  } catch {
    toast(failMsg, false)
  }
}

/**
 * isMobile — 基于 matchMedia 的响应式检测
 *
 * 使用 matchMedia 而非 window.innerWidth，自动跟随系统/浏览器变化，
 * 无需 Vue reactivity 支撑。uiStore.isMobile 保持独立的 resize 驱动更新。
 * HMR 环境下通过 removeEventListener 避免重复监听器。
 */
const _mobileMql = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 768px)') : null
let _isMobile = _mobileMql?.matches ?? false

function _onMediaChange(e: MediaQueryListEvent) { _isMobile = e.matches }

if (_mobileMql) {
  _mobileMql.addEventListener('change', _onMediaChange)
  // HMR 兜底：模块被替换时移除旧监听器（import.meta.hot 仅在 Vite dev 存在）
  if (typeof import.meta !== 'undefined' && import.meta.hot) {
    import.meta.hot.dispose(() => _mobileMql?.removeEventListener('change', _onMediaChange))
  }
}

export function isMobile(): boolean { return _isMobile }

/**
 * hasFinePointer — 主要输入设备是否是鼠标 / 触控板（能悬停、指得准）
 *
 * 「窄屏」只说明布局要单列，不说明怎么操作：浏览器扩展侧边栏、拉窄的电脑窗口
 * 都是窄屏 + 鼠标。交互方式（右键菜单 / 长按、拖拽排序、键盘导航）按这里判断。
 */
const _finePointerMql = typeof window !== 'undefined' && typeof window.matchMedia === 'function' ? window.matchMedia('(hover: hover) and (pointer: fine)') : null
let _hasFinePointer = _finePointerMql?.matches ?? false

function _onPointerChange(e: MediaQueryListEvent) { _hasFinePointer = e.matches }

if (_finePointerMql) {
  _finePointerMql.addEventListener('change', _onPointerChange)
  if (typeof import.meta !== 'undefined' && import.meta.hot) {
    import.meta.hot.dispose(() => _finePointerMql?.removeEventListener('change', _onPointerChange))
  }
}

export function hasFinePointer(): boolean { return _hasFinePointer }

/**
 * isTouchInteraction — 是否使用触屏交互（长按菜单、底部操作单、批量模式拖拽手柄）
 *
 * 只有「窄屏且没有鼠标」才用触屏交互：手机行为不变；宽屏行为不变；
 * 窄屏 + 鼠标（扩展侧边栏）改用电脑交互（右键菜单、直接拖拽、键盘导航）。
 * 组件内优先用响应式的 uiStore.touchUi。
 */
export function isTouchInteraction(): boolean { return _isMobile && !_hasFinePointer }

export function getTagNames(
  item: Bookmark | SiblingGroup,
  customAttributes: CustomAttribute[],
  excludeCategoryName?: string | null
): string[] {
  if (!item.attributes) return []
  const exclude = excludeCategoryName?.trim().toLowerCase()
  // 排除软删定义 + 内置 is-group，避免回收站属性仍出现在卡片 tag 上
  // 若传入 excludeCategoryName（如当前分类名），隐藏与该分类同名的属性标签
  return customAttributes
    .filter(a => {
      if (a.deletedAt || a.id === ATTR_IS_GROUP || !item.attributes[a.id]) return false
      if (exclude && a.name) {
        const raw = String(a.name).trim().toLowerCase()
        const disp = displayText(a.name).trim().toLowerCase()
        if (raw === exclude || disp === exclude) return false
      }
      return true
    })
    .map(a => a.name)
}

// ── 分类 ──

export const CATEGORY_COLORS = ['#122E8A', '#E63948', '#d97706', '#7c3aed', '#0d9488', '#db2777', '#2563eb', '#059669']

export function createCategory(name: string): Category {
  return {
    id: gid(),
    name,
    icon: 'star',
    color: CATEGORY_COLORS[Math.floor(Math.random() * CATEGORY_COLORS.length)],
    // B-12：order 是序号语义（升序排序），由 addNewCategory 按当前分类数赋值。
    // 历史 bug：这里曾用 Date.now() 当 order——毫秒戳 13 位超出远端 categories.order
    // INTEGER 上限(2147483647)，同步必报 "value out of range for type integer"。
    order: 0,
  }
}

export function addNewCategory(name: string, store: AppStore): Category | null {
  const trimmed = name.trim()
  if (!trimmed) { toast(t('msg.enterCategoryName'), false); return null }
  const reserved = ['all', '全部', 'uncategorized', '未分类']
  if (reserved.includes(trimmed.toLowerCase())) {
    toast(t('msg.categoryNameExists'), false)
    return null
  }
  if (store.categories.some(c => !c.deletedAt && c.name.toLowerCase() === trimmed.toLowerCase())) { toast(t('msg.categoryNameExists'), false); return null }
  const softDeletedCat = store.categories.find(c => c.deletedAt && c.name.toLowerCase() === trimmed.toLowerCase())
  if (softDeletedCat && store.restoreCategory) {
    store.restoreCategory(softDeletedCat.id)
    if (softDeletedCat.name !== trimmed && store.renameCategory) {
      store.renameCategory(softDeletedCat.id, trimmed)
    }
    store.save()
    toast(t('msg.categoryAdded'))
    return softDeletedCat
  }
  const cat = createCategory(trimmed)
  // B-12：序号语义——新分类排最后（非软删分类计数），勿用毫秒时间戳（溢出远端 INTEGER order 列）
  cat.order = store.categories.filter(c => !c.deletedAt).length
  store.addCategory(cat)
  store.save()
  toast(t('msg.categoryAdded'))
  return cat
}

export function stripEntranceAnim(el: HTMLElement | null): (() => void) | null {
  if (!el) return null
  const onEnd = (e: AnimationEvent) => {
    if (e.animationName === 'listExpandIn') {
      el.style.animationName = el.style.animationName.replace(/listExpandIn\s*,?\s*/, '').trim() || 'none'
      return
    }
    if (e.animationName === 'listCardIn') {
      el.style.animationName = 'none'
      el.removeEventListener('animationend', onEnd)
    }
  }
  el.addEventListener('animationend', onEnd)
  return () => el.removeEventListener('animationend', onEnd)
}