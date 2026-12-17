// extension/panel-bridge.js — 侧边栏壳与主站 iframe 之间的协议纯函数（无 chrome.* / DOM 依赖，vitest 可测）
//
// 2.0 起侧边栏不再自带书签客户端：sidepanel.html 只放一个 iframe 嵌入主站 /app?mode=panel，
// 登录、读写、加密、同步、AI 预填全部由主站完成。本文件只负责「扩展 → 主站」推当前标签页、
// 「主站 → 扩展」回报是否已收藏的消息格式与校验，协议须与主站 src/lib/extPanel.ts 保持一致。

/** 生产主站 origin */
export const APP_ORIGIN = 'https://ulink.ren'
/** 与主站 src/lib/extPanel.ts 的 EXT_MSG_NS / EXT_MSG_VERSION 一致 */
export const MSG_NS = 'ulink-ext'
export const MSG_VERSION = 1

/** 本地调试允许的主站 origin（加载未打包扩展时用 sidepanel.html?app=<origin> 覆盖） */
const DEV_APP_ORIGINS = [
  'http://localhost:5173',
  'http://localhost:4173',
  'http://127.0.0.1:5173',
  'http://127.0.0.1:4173',
]

/** 解析主站 origin：只允许覆盖为本地调试地址，其余一律回落生产 */
export function resolveAppOrigin(search) {
  try {
    var o = new URLSearchParams(search || '').get('app')
    if (o && DEV_APP_ORIGINS.indexOf(o) !== -1) return o
  } catch (_) {}
  return APP_ORIGIN
}

/** iframe 地址 */
export function appPanelUrl(origin) {
  return origin + '/app?mode=panel'
}

function isHttpUrl(u) {
  if (!u || typeof u !== 'string') return false
  try {
    var p = new URL(u).protocol
    return p === 'http:' || p === 'https:'
  } catch (_) {
    return false
  }
}

/**
 * 由标签页 + 现场提取的元数据组装推给主站的当前页信息。
 * 内部页 / 拿不到网址（无 activeTab 授权）时返回 null，主站据此隐藏「当前页」卡片。
 * 备注候选：用户划选的文字 > 视频当前字幕（带时间点）。
 */
export function buildTabPayload(tab, meta) {
  if (!tab || !isHttpUrl(tab.url)) return null
  var m = meta || {}
  var videoNote = m.currentSubtitle && m.videoTime ? '【' + m.videoTime + '】' + m.currentSubtitle : ''
  return {
    url: tab.url,
    title: (m.title || tab.title || '').trim(),
    description: (m.description || '').trim(),
    selection: (m.selection || videoNote || '').trim(),
    icon: isHttpUrl(m.icon) ? m.icon : (isHttpUrl(tab.favIconUrl) ? tab.favIconUrl : ''),
  }
}

/** 组装发给主站的消息 */
export function toAppMessage(type, extra) {
  var msg = { ns: MSG_NS, v: MSG_VERSION, type: type }
  if (extra) for (var k in extra) msg[k] = extra[k]
  return msg
}

/**
 * 校验主站发来的消息：origin 必须是当前 iframe 的主站 origin，且命名空间 / 版本 / 类型匹配。
 * 返回 { type: 'ready' } | { type: 'matched', url, saved } | { type: 'consent-request' } | { type: 'consent-revoke' }
 *   | { type: 'bookmarks-request' } | { type: 'assist-enable' | 'assist-disable' | 'assist-unhide' } | { type: 'site-index', hashes } | null
 */
export function parseAppMessage(origin, data, appOrigin) {
  if (origin !== appOrigin || !data || typeof data !== 'object') return null
  if (data.ns !== MSG_NS || data.v !== MSG_VERSION) return null
  if (data.type === 'ready') return { type: 'ready' }
  if (data.type === 'captions-request' && typeof data.id === 'string' && data.id.length === 36 && isHttpUrl(data.url)) {
    return { type: 'captions-request', id: data.id, url: data.url }
  }
  if (data.type === 'fill-apply' && typeof data.id === 'string' && /^[a-f0-9-]{36}$/.test(data.id) &&
      typeof data.username === 'string' && data.username.length <= 1024 &&
      typeof data.password === 'string' && data.password.length > 0 && data.password.length <= 4096 &&
      !/[\r\n]/.test(data.username) && !/[\r\n]/.test(data.password)) {
    return { type: 'fill-apply', id: data.id, username: data.username, password: data.password }
  }
  if (data.type === 'matched' && typeof data.url === 'string') {
    return { type: 'matched', url: data.url, saved: data.saved === true }
  }
  // 2.1「在网页上保存密码」：主站同意弹窗里点了「同意并开启」/ 用户关闭功能
  if (data.type === 'consent-request') return { type: 'consent-request' }
  if (data.type === 'consent-revoke') return { type: 'consent-revoke' }
  // 2.1.1：从浏览器书签导入 / 划词保存开关 / 已收藏网站索引
  if (data.type === 'bookmarks-request') return { type: 'bookmarks-request' }
  if (data.type === 'assist-enable') return { type: 'assist-enable' }
  if (data.type === 'assist-disable') return { type: 'assist-disable' }
  if (data.type === 'assist-unhide') return { type: 'assist-unhide' }
  if (data.type === 'site-index') {
    var hashes = parseSiteIndex(data.hashes)
    return hashes ? { type: 'site-index', hashes: hashes } : null
  }
  return null
}

// ── 2.1「在网页上保存密码」 ──

/** 可选权限：只申请 http / https 网站（不含 file:// 等） */
export const SITE_ORIGINS = ['http://*/*', 'https://*/*']
/** 动态注册的登录识别脚本 ID；「已注册」即功能处于开启状态 */
export const LOGIN_SCRIPT_ID = 'ulink-login-detect'
/** 识别到的登录在后台内存里最多留这么久（等用户在提示框里点保存，或跨页面跳转后再弹） */
export const CREDENTIAL_TTL_MS = 120000

/**
 * 推给主站的扩展能力：granted = 登录识别已开启（脚本已注册）。
 * 2.1.1 起另带：browserBookmarks（支持从浏览器书签导入）、webAssist（支持划词保存与已收藏提示）、
 * assist = { on: 划词保存已开启, hidden: 用户隐藏了按钮的网站数 }
 */
export function buildCaps(granted, version, assist) {
  var a = assist || {}
  return {
    siteCredentials: true,
    granted: granted === true,
    version: typeof version === 'string' ? version : '',
    browserBookmarks: true,
    webAssist: true,
    webAssistOn: a.on === true,
    webAssistHidden: typeof a.hidden === 'number' && a.hidden > 0 ? Math.floor(a.hidden) : 0,
  }
}

/** 主机名（小写、去 www.）；非 http(s) 返回 '' */
export function hostOf(url) {
  try {
    var u = new URL(url)
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return ''
    return u.hostname.toLowerCase().replace(/^www\./, '')
  } catch (_) {
    return ''
  }
}

/**
 * 登录后跳转到的页面是否还是同一个网站：同主机，或一方是另一方的子域（accounts.x.com → x.com）。
 * 用于决定跳转后的新页面是否还该弹「保存密码」提示。兄弟子域（a.github.io / b.github.io）不算。
 */
export function sameSiteHost(a, b) {
  if (!a || !b) return false
  if (a === b) return true
  var short = a.length < b.length ? a : b
  var long = a.length < b.length ? b : a
  return short.indexOf('.') !== -1 && long.slice(-(short.length + 1)) === '.' + short
}

/**
 * 校验内容脚本报上来的登录：用户名、密码非空且不超长。
 * 网址不信任内容脚本，由后台取 sender.tab.url。
 */
export function sanitizeCapturedLogin(raw) {
  if (!raw || typeof raw !== 'object') return null
  var username = typeof raw.username === 'string' ? raw.username.trim().slice(0, 256) : ''
  var password = typeof raw.password === 'string' ? raw.password : ''
  if (!username || !password || password.length > 1024) return null
  return { username: username, password: password }
}

/** 主站回报的网址是否就是当前推过去的那一页（主站会把网址规整成 URL.href，这里同样规整再比） */
export function sameUrl(a, b) {
  try {
    return new URL(a).href === new URL(b).href
  } catch (_) {
    return false
  }
}

// ── 2.1.1 从浏览器书签导入 ──

/** 可选权限：读取浏览器书签（只在用户点「从浏览器书签导入」时申请） */
export const BOOKMARK_PERMISSIONS = ['bookmarks']
/** 一次最多交给主站的书签条数（主站同样截断） */
export const BOOKMARK_IMPORT_MAX = 20000

/**
 * 把 chrome.bookmarks.getTree() 的结果展开成书签列表。
 * folder = 所在的第一层文件夹名（书签栏 / 其他书签 / 移动设备书签这几个根容器下的那一层）；
 * 直接放在根容器里的书签 folder 为 ''。只收 http(s) 地址（跳过 javascript: 小书签、内部页）。
 * 返回 { items: [{ title, url, folder, addedAt }], total }，total 为截断前的条数。
 */
export function flattenBookmarkTree(tree, max) {
  var limit = typeof max === 'number' && max > 0 ? max : BOOKMARK_IMPORT_MAX
  var items = []
  var total = 0
  function walk(node, depth, folder) {
    if (!node || typeof node !== 'object') return
    if (typeof node.url === 'string') {
      if (!isHttpUrl(node.url)) return
      total++
      if (items.length < limit) {
        items.push({
          title: typeof node.title === 'string' ? node.title.slice(0, 300) : '',
          url: node.url.slice(0, 2048),
          folder: folder.slice(0, 100),
          addedAt: typeof node.dateAdded === 'number' ? node.dateAdded : 0,
        })
      }
      return
    }
    var kids = Array.isArray(node.children) ? node.children : []
    // depth 0 = 看不见的总根；1 = 书签栏等根容器；2 = 用户的第一层文件夹
    var next = depth === 2 ? (typeof node.title === 'string' ? node.title.trim() : '') : folder
    for (var i = 0; i < kids.length; i++) walk(kids[i], depth + 1, next)
  }
  var roots = Array.isArray(tree) ? tree : [tree]
  for (var r = 0; r < roots.length; r++) walk(roots[r], 0, '')
  return { items: items, total: total }
}

// ── 2.1.1 划词保存 + 已收藏网站提示 ──

/** 动态注册的划词保存脚本 ID；「已注册」即划词保存处于开启状态 */
export const ASSIST_SCRIPT_ID = 'ulink-web-assist'
/** 主站推来的已收藏网站索引最多收这么多条 */
export const SITE_INDEX_MAX = 20000

/** 校验主站推来的网站索引：16 位小写十六进制串的数组，去重截断；不合法返回 null */
export function parseSiteIndex(raw) {
  if (!Array.isArray(raw)) return null
  var seen = {}
  var out = []
  for (var i = 0; i < raw.length && out.length < SITE_INDEX_MAX; i++) {
    var h = raw[i]
    if (typeof h === 'string' && /^[0-9a-f]{16}$/.test(h) && !seen[h]) { seen[h] = 1; out.push(h) }
  }
  return out
}

/** 参与哈希的字符串：与主站 src/lib/extSiteIndex.ts 的 siteIndexInput 一致 */
export function siteIndexInput(host) {
  return 'ulink-site:' + host
}

/**
 * 打开的网站要查哪些主机：本身和各级上级域名（至少两段）。
 * 例如 docs.github.com → [docs.github.com, github.com]；收藏过 github.com 时子域名也算「存过这个网站」。
 */
export function siteLookupHosts(host) {
  if (!host) return []
  var parts = host.split('.')
  var out = []
  for (var i = 0; i + 2 <= parts.length; i++) out.push(parts.slice(i).join('.'))
  return out
}
