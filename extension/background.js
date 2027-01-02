// background.js — 与链（ulink）Extension 2.1
//
// 2.0 起侧边栏是主站 iframe 壳（见 sidepanel.js）。后台只负责：
// - 右键菜单 / 快捷键：打开侧边栏并让主站弹出保存（AI 预填与主站一致）；侧边栏打不开时退回「新标签打开主站保存」；
// - 为侧边栏读取当前标签页与现场元数据（activeTab 授权范围内）；
// - 2.1「在网页上保存密码」：用户在与链里单独同意并授予可选权限后注册登录识别脚本；识别到的登录只暂存在
//   内存里（最多 2 分钟），用户在网页提示框里点「保存」才交给侧边栏里的与链加密保存。扩展不存任何密码。
// - 2.1.1「划词保存 + 已收藏提示」：用户在与链里开启后注册划词脚本；选中文字时在网页上显示「存到与链」按钮
//   （扩展自己的页面，网页读不到），点了才读选中的文字；打开存过的网站时工具栏图标显示「•」。
//   已收藏网站只以哈希形式存在扩展本地（由侧边栏里的与链推来），不存网址。

// ── 跨浏览器 API 统一兼容（Chrome, Edge, Firefox, Brave, Arc 等）──
if (typeof globalThis.chrome === 'undefined' && typeof globalThis.browser !== 'undefined') {
  globalThis.chrome = globalThis.browser
}

import { decideOpenPwa } from './pwa-open.js'
import { extractPageMetadataInTab } from './meta-extract.js'
import { FILL_TTL_MS, passwordFillInTab } from './password-fill.js'
import {
  ASSIST_SCRIPT_ID,
  buildTabPayload,
  CREDENTIAL_TTL_MS,
  hostOf,
  LOGIN_SCRIPT_ID,
  sameSiteHost,
  sanitizeCapturedLogin,
  siteIndexInput,
  siteLookupHosts,
  SITE_ORIGINS,
} from './panel-bridge.js'

const PWA_URL = 'https://ulink.ren'
// H10：仅按 PWA / 本地 dev 域名匹配已开标签，无需 tabs 权限遍历全部标签 URL
const PWA_TAB_URL_PATTERNS = [
  PWA_URL + '/*',
  'http://localhost:5173/*',
  'https://localhost:5173/*',
  'http://127.0.0.1:5173/*',
  'http://localhost:4173/*',
  'http://localhost:5174/*',
]
/** 待侧边栏领取的保存请求有效期：侧边栏冷启动加载主站一般在数秒内 */
const PENDING_SAVE_TTL_MS = 60000
/** 用户主动保存时最多等网页这么久，超时就只用网址和标题（网页脚本卡死时注入的脚本排不上队） */
const SAVE_META_TIMEOUT_MS = 1000

// ── 统一网页元数据抓取（现场提取 OpenGraph、SEO 描述、划词与视频字幕）──
async function extractTabMeta(tab) {
  const base = {
    title: (tab && tab.title) || '',
    description: '',
    keywords: '',
    selection: '',
    icon: (tab && tab.favIconUrl) || '',
    videoTime: '',
    currentSubtitle: '',
  }
  if (!tab || !tab.id || !tab.url || (!tab.url.startsWith('http://') && !tab.url.startsWith('https://'))) {
    return base
  }
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractPageMetadataInTab,
      // 默认要等网页加载完才执行，慢网页会等很久；没读全的简介在加载完成后会再读一次
      injectImmediately: true,
    })
    const r = results && results[0] && results[0].result
    if (r) {
      return {
        title: r.title || tab.title || '',
        description: r.description || '',
        keywords: r.keywords || '',
        selection: r.selection || '',
        icon: r.icon || tab.favIconUrl || '',
        videoTime: r.videoTime || '',
        currentSubtitle: r.currentSubtitle || '',
      }
    }
  } catch (_) {
    // 受限或不可注入页面（无 activeTab 授权、商店页等）静默降级为标签属性
  }
  return base
}

/** 保存用：网页迟迟不响应时退回标签页自带的标题和图标 */
function extractTabMetaForSave(tab) {
  let timer
  const fallback = new Promise(function (resolve) {
    timer = setTimeout(function () {
      resolve({ title: (tab && tab.title) || '', icon: (tab && tab.favIconUrl) || '' })
    }, SAVE_META_TIMEOUT_MS)
  })
  return Promise.race([extractTabMeta(tab), fallback]).finally(function () { clearTimeout(timer) })
}

// ── 初始化：创建右键菜单（每次 worker 启动时执行，以防重启后丢失）──
chrome.contextMenus.removeAll(function () {
  chrome.contextMenus.create({
    id: 'save-to-linkvault',
    title: chrome.i18n.getMessage('menu_save_page'),
    contexts: ['page', 'link'],
  })
  chrome.contextMenus.create({
    id: 'save-selection-to-linkvault',
    title: chrome.i18n.getMessage('menu_save_selection'),
    contexts: ['selection'],
  })
  if (chrome.sidePanel?.open) {
    chrome.contextMenus.create({
      id: 'ulink-password-fill',
      title: chrome.i18n.getMessage('menu_password_fill'),
      contexts: ['editable'],
      documentUrlPatterns: ['https://*/*'],
    })
  }
})

// ── 点击工具栏图标：由扩展自己打开侧边栏 ──
// 让浏览器代开（openPanelOnActionClick: true）拿不到 activeTab 授权，没开网站权限的用户就看不到当前页卡片。
// 浏览器会记住这个设置，2.3.1 及以前存的是 true，必须明确改回 false；每次后台启动都设，不依赖安装事件。
if (chrome.sidePanel && typeof chrome.sidePanel.setPanelBehavior === 'function') {
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(function () {})
}
if (chrome.action && chrome.action.onClicked) {
  chrome.action.onClicked.addListener(function (tab) {
    openPanel(tab)
    // 侧边栏本来就开着：由它决定刷新成当前页，还是（已经是当前页时）收起
    chrome.runtime.sendMessage({ type: 'PANEL_ICON_CLICKED', windowId: tab.windowId }).catch(function () {})
  })
}

/**
 * 在用户手势内打开侧边栏。必须在监听器里同步调用（先 await 别的会丢失手势）。
 * 返回 Promise<boolean>：是否成功打开。
 */
function openPanel(tab) {
  try {
    if (chrome.sidePanel && typeof chrome.sidePanel.open === 'function' && tab && tab.windowId !== undefined) {
      return chrome.sidePanel.open({ windowId: tab.windowId }).then(function () { return true }, function () { return false })
    }
    // Firefox：sidebar_action
    if (globalThis.browser && globalThis.browser.sidebarAction && typeof globalThis.browser.sidebarAction.open === 'function') {
      return globalThis.browser.sidebarAction.open().then(function () { return true }, function () { return false })
    }
  } catch (_) {}
  return Promise.resolve(false)
}

/** 等侧边栏领取的保存：{ save: { tabId, tab }, at } */
let pendingSave = null
// 只在后台传递目标和挑战编号。密码由侧栏直接送往绑定的文档。
const pendingFills = new Map()

async function preparePasswordFill(info, tab) {
  if (!tab?.active || tab.incognito || tab.id == null || !info.editable ||
      (info.frameId != null && info.frameId !== 0) || (info.frameUrl && info.frameUrl !== info.pageUrl) ||
      !tab.url?.startsWith('https://') || info.pageUrl !== tab.url) return
  const opened = openPanel(tab)
  const request = {
    id: crypto.randomUUID(),
    url: tab.url,
    tabId: tab.id,
    expiresAt: Date.now() + FILL_TTL_MS,
  }
  pendingFills.set(tab.windowId, request)
  setTimeout(() => {
    if (pendingFills.get(tab.windowId) === request) pendingFills.delete(tab.windowId)
  }, FILL_TTL_MS)
  try {
    const [injection] = await chrome.scripting.executeScript({
      target: { tabId: tab.id, frameIds: [0] },
      func: passwordFillInTab,
      args: [request, null],
    })
    if (await opened) {
      if (pendingFills.get(tab.windowId) === request) {
        request.documentId = injection?.result === true ? injection.documentId : null
        request.prepared = true
        try {
          await chrome.runtime.sendMessage({ type: 'PANEL_FILL_AVAILABLE', windowId: tab.windowId })
        } catch (_) { /* 侧边栏尚未加载完成，等就绪后由 takePasswordFill 领取 */ }
      }
    } else if (pendingFills.get(tab.windowId) === request) {
      pendingFills.delete(tab.windowId)
    }
  } catch (_) {
    if (pendingFills.get(tab.windowId) !== request) return
    request.prepared = true
    request.documentId = null
    chrome.runtime.sendMessage({ type: 'PANEL_FILL_AVAILABLE', windowId: tab.windowId }).catch(function () {})
  }
}

/**
 * 保存入口（右键菜单 / 快捷键共用）：侧边栏能打开就在侧边栏里保存，否则退回新标签打开主站保存。
 * override：右键链接时保存链接本身；右键划词时用菜单给的划词文字兜底。
 */
function saveViaPanel(tab, override, alreadyOpened) {
  // 同步发起，保住用户手势；网页上的「存到与链」按钮已在自己的点击里打开了侧边栏，直接传入结果
  const opened = alreadyOpened || openPanel(tab)
  const o = override || {}
  // 保存的是链接本身时用不到当前网页的信息，不必等它
  return (o.url ? Promise.resolve({}) : extractTabMetaForSave(tab)).then(async function (meta) {
    const payload = o.url
      ? buildTabPayload({ url: o.url, title: o.url }, null)
      : buildTabPayload(tab, {
        title: meta.title,
        description: meta.description,
        selection: meta.selection || o.selection || '',
        icon: meta.icon,
        videoTime: meta.videoTime,
        currentSubtitle: meta.currentSubtitle,
      })
    if (!payload) return
    if (!(await opened)) {
      openPwaWithUrl(payload.url, payload.title, payload.selection || payload.description)
      return
    }
    const save = { tabId: tab && tab.id, tab: payload }
    pendingSave = { save, at: Date.now() }
    // 侧边栏已开且主站就绪：直接交付；否则等侧边栏 PANEL_READY 来领
    try {
      const res = await chrome.runtime.sendMessage({ type: 'PANEL_SAVE', save })
      if (res && res.ok) pendingSave = null
    } catch (_) { /* 侧边栏尚未加载完成，留待领取 */ }
  })
}

// ── 右键菜单 ──
chrome.contextMenus.onClicked.addListener(function (info, tab) {
  if (info.menuItemId === 'save-to-linkvault') {
    saveViaPanel(tab, info.linkUrl ? { url: info.linkUrl } : null)
  } else if (info.menuItemId === 'save-selection-to-linkvault') {
    saveViaPanel(tab, { selection: info.selectionText || '' })
  } else if (info.menuItemId === 'ulink-password-fill') {
    void preparePasswordFill(info, tab)
  }
})

// ── 快捷键 Ctrl+Shift+S ──
// activeTab 在命令/用户手势触发时瞬态授权当前标签，无需持久 tabs 权限
chrome.commands.onCommand.addListener(function (command, tab) {
  if (command !== 'save-to-linkvault') return
  if (tab) {
    saveViaPanel(tab)
    return
  }
  // 旧版浏览器 onCommand 不带 tab：查询后已失去手势，侧边栏可能打不开，saveViaPanel 内会自动退回
  chrome.tabs.query({ active: true, currentWindow: true }).then(function (tabs) {
    if (tabs && tabs[0]) saveViaPanel(tabs[0])
  })
})

/** 侧边栏打不开时的退路：新标签页打开主站（已开则复用），由主站 ext_save 参数静默保存 */
function openPwaWithUrl(url, title, notes) {
  return new Promise(function (resolve) {
    // decideOpenPwa 经 ES module import 引入（SW 无 window）。协议拦截+URL 构造在 pwa-open.js 纯函数内，vitest 锁全分支。
    var decision = decideOpenPwa(url, title, notes, PWA_URL)
    if (!decision.shouldOpen) { resolve({ ok: false, reason: decision.reason }); return }

    // H10：按 URL pattern 仅匹配 PWA 标签，不读用户其它标签 URL
    chrome.tabs.query({ url: PWA_TAB_URL_PATTERNS }, function (tabs) {
      if (chrome.runtime.lastError) { resolve({ ok: false, reason: chrome.runtime.lastError.message }); return }
      var existing = tabs && tabs[0]
      if (existing) {
        chrome.tabs.update(existing.id, { active: true, url: decision.targetUrl })
        if (chrome.windows && typeof chrome.windows.update === 'function' && existing.windowId) {
          chrome.windows.update(existing.windowId, { focused: true }).catch(function () {})
        }
      } else {
        chrome.tabs.create({ url: decision.targetUrl })
      }
      resolve({ ok: true })
    })
  })
}

// ── 2.1 在网页上保存密码 ──

/** 识别到、等用户确认的登录：tabId → { url, host, username, password, at, shown } —— 只在内存里 */
const capturedLogins = new Map()
/** 用户已点「保存」、等侧边栏领取的登录：{ credential: { url, username, password }, at } */
let pendingCredential = null
const NEVER_KEY = 'loginNeverSites'

function freshCapture(tabId) {
  const c = capturedLogins.get(tabId)
  if (!c) return null
  if (Date.now() - c.at > CREDENTIAL_TTL_MS) { capturedLogins.delete(tabId); return null }
  return c
}

/** 发消息的是本扩展里的哪个页面（侧边栏 / 提示框）；内容脚本返回 '' */
function extPage(sender) {
  const base = chrome.runtime.getURL('')
  return sender && typeof sender.url === 'string' && sender.url.indexOf(base) === 0
    ? sender.url.slice(base.length).split(/[?#]/)[0]
    : ''
}

async function loginDetectOn() {
  try {
    const list = await chrome.scripting.getRegisteredContentScripts({ ids: [LOGIN_SCRIPT_ID] })
    return !!(list && list.length)
  } catch (_) {
    return false
  }
}

async function enableLoginDetect() {
  if (!(await chrome.permissions.contains({ origins: SITE_ORIGINS }))) return false
  if (await loginDetectOn()) return true
  try {
    await chrome.scripting.registerContentScripts([{
      id: LOGIN_SCRIPT_ID,
      js: ['login-core.js', 'login-detect.js'],
      matches: SITE_ORIGINS,
      // 不在与链自己的网站上问「要不要把与链的密码存进与链」
      excludeMatches: ['https://ulink.ren/*'],
      runAt: 'document_idle',
      allFrames: false,
      persistAcrossSessions: true,
    }])
    return true
  } catch (_) {
    return false
  }
}

// ── 2.1.1 划词保存 + 已收藏网站提示 ──

const HIDDEN_KEY = 'assistHiddenSites'
const INDEX_KEY = 'siteIndex'
/** 已收藏网站的哈希集合（侧边栏里的与链推来，存本地）；null = 还没从存储读出 */
let siteIndex = null

async function assistOn() {
  try {
    const list = await chrome.scripting.getRegisteredContentScripts({ ids: [ASSIST_SCRIPT_ID] })
    return !!(list && list.length)
  } catch (_) {
    return false
  }
}

async function enableAssist() {
  if (!(await chrome.permissions.contains({ origins: SITE_ORIGINS }))) return false
  if (await assistOn()) return true
  try {
    await chrome.scripting.registerContentScripts([{
      id: ASSIST_SCRIPT_ID,
      js: ['assist.js'],
      matches: SITE_ORIGINS,
      excludeMatches: ['https://ulink.ren/*'],
      runAt: 'document_idle',
      allFrames: false,
      persistAcrossSessions: true,
    }])
    return true
  } catch (_) {
    return false
  }
}

async function disableAssist() {
  try { await chrome.scripting.unregisterContentScripts({ ids: [ASSIST_SCRIPT_ID] }) } catch (_) { /* 本就没注册 */ }
  siteIndex = new Set()
  try { await chrome.storage.local.remove(INDEX_KEY) } catch (_) {}
}

async function hiddenSites() {
  try {
    const r = await chrome.storage.local.get(HIDDEN_KEY)
    return Array.isArray(r[HIDDEN_KEY]) ? r[HIDDEN_KEY] : []
  } catch (_) {
    return []
  }
}

async function loadSiteIndex() {
  if (siteIndex) return siteIndex
  try {
    const r = await chrome.storage.local.get(INDEX_KEY)
    siteIndex = new Set(Array.isArray(r[INDEX_KEY]) ? r[INDEX_KEY] : [])
  } catch (_) {
    siteIndex = new Set()
  }
  return siteIndex
}

async function siteHash(host) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(siteIndexInput(host)))
  return Array.from(new Uint8Array(buf).slice(0, 8)).map(function (b) { return b.toString(16).padStart(2, '0') }).join('')
}

/** 这个网站（或它的上级域名）存过吗 */
async function siteSaved(url) {
  const host = hostOf(url || '')
  if (!host) return false
  const index = await loadSiteIndex()
  if (!index.size) return false
  for (const h of siteLookupHosts(host)) {
    if (index.has(await siteHash(h))) return true
  }
  return false
}

/**
 * 工具栏弱提示：存过这个网站显示「•」。侧边栏里的与链已判定「本页已收藏」时显示的「✓」优先，不覆盖。
 * 只在划词保存 / 已收藏提示开启时工作。
 */
async function refreshSiteBadge(tabId, url) {
  if (tabId == null || !chrome.action || !chrome.action.setBadgeText) return
  if (!(await assistOn())) return
  const hit = await siteSaved(url)
  let current = ''
  try { current = await chrome.action.getBadgeText({ tabId }) } catch (_) { return }
  if (current === '✓') return
  const text = hit ? '•' : ''
  if (current === text) return
  chrome.action.setBadgeText({ tabId, text }).catch(function () {})
  if (hit && chrome.action.setBadgeBackgroundColor) {
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#8A8F99' }).catch(function () {})
  }
}

if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
    if (pendingFills.get(tab.windowId)?.tabId === tabId && (changeInfo.url || changeInfo.status === 'loading')) {
      pendingFills.delete(tab.windowId)
    }
    if (changeInfo.status === 'complete' && tab && tab.url) refreshSiteBadge(tabId, tab.url)
  })
}
if (chrome.tabs && chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener(function (info) {
    pendingFills.delete(info.windowId)
    chrome.tabs.get(info.tabId).then(function (tab) {
      if (tab && tab.url) refreshSiteBadge(tab.id, tab.url)
    }).catch(function () {})
  })
}

async function disableLoginDetect() {
  capturedLogins.clear()
  pendingCredential = null
  try { await chrome.scripting.unregisterContentScripts({ ids: [LOGIN_SCRIPT_ID] }) } catch (_) { /* 本就没注册 */ }
}

async function neverSites() {
  try {
    const r = await chrome.storage.local.get(NEVER_KEY)
    return Array.isArray(r[NEVER_KEY]) ? r[NEVER_KEY] : []
  } catch (_) {
    return []
  }
}

function closePromptIn(tabId) {
  if (tabId == null) return
  chrome.tabs.sendMessage(tabId, { type: 'LOGIN_PROMPT_CLOSE' }).catch(function () {})
}

/** 交给侧边栏：已打开且与链就绪就直接交付，否则留着等 PANEL_READY 领取 */
async function deliverCredential(credential) {
  pendingCredential = { credential, at: Date.now() }
  try {
    const res = await chrome.runtime.sendMessage({ type: 'PANEL_CREDENTIAL', credential })
    if (res && res.ok) pendingCredential = null
  } catch (_) { /* 侧边栏尚未加载完成 */ }
}

// 用户在浏览器扩展设置里撤掉了「读取所有网站」：停止识别，并告诉侧边栏（与链据此记一笔撤回）
if (chrome.permissions && chrome.permissions.onRemoved) {
  chrome.permissions.onRemoved.addListener(function (removed) {
    const origins = (removed && removed.origins) || []
    if (!origins.some(function (o) { return SITE_ORIGINS.indexOf(o) !== -1 || o === '<all_urls>' })) return
    loginDetectOn().then(function (wasOn) {
      return disableLoginDetect().then(function () {
        if (wasOn) chrome.runtime.sendMessage({ type: 'LOGIN_DETECT_REVOKED' }).catch(function () {})
      })
    })
    assistOn().then(function (wasOn) {
      return disableAssist().then(function () {
        if (wasOn) chrome.runtime.sendMessage({ type: 'ASSIST_REVOKED' }).catch(function () {})
      })
    })
  })
}

if (chrome.tabs && chrome.tabs.onRemoved) {
  chrome.tabs.onRemoved.addListener(function (tabId) { capturedLogins.delete(tabId) })
}
chrome.windows?.onRemoved?.addListener(windowId => pendingFills.delete(windowId))

// ── 消息路由：侧边栏 / 提示框 / 内容脚本 ↔ 后台 ──
chrome.runtime.onMessage.addListener(function (msg, sender, sendResponse) {
  // 只接受本扩展自身发出的消息（侧边栏、提示框、本扩展的内容脚本），拒绝外部页面/其它扩展伪造指令
  if (!sender || sender.id !== chrome.runtime.id || !msg) return
  const page = extPage(sender)
  const tabId = sender.tab && sender.tab.id

  // 用发消息时的文档 URL，避免提交跳转时用新页面 URL 错配凭据。
  if (msg.type === 'LOGIN_CAPTURED' && !page && tabId != null && sender.frameId === 0) {
    const login = sanitizeCapturedLogin(msg)
    const url = sender.url || ''
    const host = hostOf(url)
    if (!login || !host) { sendResponse({ ok: false }); return }
    // 先同步记下：登录提交后页面立刻跳转，新页面的 LOGIN_PENDING 可能比读存储还快；
    // 「此网站不再询问」的判断随后补上（命中就删掉），且 LOGIN_PENDING 也会再查一遍
    const entry = { url, host, username: login.username, password: login.password, at: Date.now(), shown: false }
    capturedLogins.set(tabId, entry)
    neverSites().then(function (never) {
      const blocked = never.indexOf(host) !== -1
      if (blocked && capturedLogins.get(tabId) === entry) capturedLogins.delete(tabId)
      sendResponse({ ok: !blocked })
    })
    return true
  }

  // 内容脚本：这个标签页有没有待确认的登录（同一网站才弹，且只弹一次）
  if (msg.type === 'LOGIN_PENDING' && !page && tabId != null) {
    const c = freshCapture(tabId)
    const here = hostOf(sender.tab.url || sender.url || '')
    if (!c || c.shown || !sameSiteHost(c.host, here)) { sendResponse({ show: false }); return }
    // 再查一次「不再询问」（捕获时的异步判断可能还没回来）
    neverSites().then(function (never) {
      if (never.indexOf(c.host) !== -1 || c.shown || capturedLogins.get(tabId) !== c) {
        if (never.indexOf(c.host) !== -1) capturedLogins.delete(tabId)
        sendResponse({ show: false })
        return
      }
      c.shown = true
      sendResponse({ show: true })
    })
    return true
  }

  // 提示框：只给域名与用户名，不给密码
  if (msg.type === 'PROMPT_INFO' && page === 'login-prompt.html' && tabId != null) {
    const c = freshCapture(tabId)
    sendResponse(c ? { host: c.host, username: c.username } : null)
    return
  }

  // 提示框：用户点了「保存」（侧边栏已在点击里打开）
  if (msg.type === 'PROMPT_SAVE' && page === 'login-prompt.html' && tabId != null) {
    const c = freshCapture(tabId)
    capturedLogins.delete(tabId)
    closePromptIn(tabId)
    if (c) deliverCredential({ url: c.url, username: c.username, password: c.password })
    sendResponse({ ok: !!c })
    return
  }

  // 提示框：暂不 / 此网站不再询问
  if (msg.type === 'PROMPT_DISMISS' && page === 'login-prompt.html' && tabId != null) {
    const c = capturedLogins.get(tabId)
    capturedLogins.delete(tabId)
    closePromptIn(tabId)
    if (msg.never === true && c) {
      neverSites().then(function (never) {
        if (never.indexOf(c.host) === -1) never.push(c.host)
        return chrome.storage.local.set({ [NEVER_KEY]: never.slice(-500) })
      }).catch(function () {})
    }
    sendResponse({ ok: true })
    return
  }

  // 网页里的划词脚本：这个网站是不是被用户隐藏了按钮
  if (msg.type === 'ASSIST_STATE' && !page && tabId != null) {
    const host = hostOf(sender.tab.url || sender.url || '')
    hiddenSites().then(function (hidden) { sendResponse({ hidden: !host || hidden.indexOf(host) !== -1 }) })
    return true
  }

  // 「存到与链」按钮：用户点了保存（侧边栏已在按钮自己的点击里打开）。这时才向网页要选中的文字
  if (msg.type === 'ASSIST_SAVE' && page === 'assist-button.html' && tabId != null) {
    const tab = sender.tab
    chrome.tabs.sendMessage(tabId, { type: 'ASSIST_TAKE_SELECTION' }).catch(function () { return null }).then(function (res) {
      const selection = res && typeof res.text === 'string' ? res.text.slice(0, 4000) : ''
      saveViaPanel(tab, { selection }, Promise.resolve(true))
    })
    sendResponse({ ok: true })
    return
  }

  // 「存到与链」按钮：在此网站不再显示
  if (msg.type === 'ASSIST_HIDE' && page === 'assist-button.html' && tabId != null) {
    const host = hostOf(sender.tab.url || sender.url || '')
    chrome.tabs.sendMessage(tabId, { type: 'ASSIST_OFF' }).catch(function () {})
    if (host) {
      hiddenSites().then(function (hidden) {
        if (hidden.indexOf(host) === -1) hidden.push(host)
        return chrome.storage.local.set({ [HIDDEN_KEY]: hidden.slice(-500) })
      }).catch(function () {})
    }
    sendResponse({ ok: true })
    return
  }

  // 侧边栏：开启 / 关闭登录识别与划词保存、查询状态、推送已收藏网站索引
  if (page === 'sidepanel.html') {
    if (msg.type === 'ENABLE_LOGIN_DETECT') {
      enableLoginDetect().then(function (ok) { sendResponse({ ok }) })
      return true
    }
    if (msg.type === 'PANEL_TAKE_FILL') {
      const request = pendingFills.get(msg.windowId)
      if (request?.prepared) pendingFills.delete(msg.windowId)
      sendResponse(request?.prepared && Date.now() < request.expiresAt ? request : null)
      return
    }
    // release：另一项也没开时，外壳可以交还「读取所有网站」权限
    if (msg.type === 'DISABLE_LOGIN_DETECT') {
      disableLoginDetect().then(assistOn).then(function (other) { sendResponse({ ok: true, release: !other }) })
      return true
    }
    if (msg.type === 'LOGIN_DETECT_STATE') {
      Promise.all([loginDetectOn(), assistOn(), hiddenSites()]).then(function (r) {
        sendResponse({ on: r[0], assistOn: r[1], assistHidden: r[2].length })
      })
      return true
    }
    if (msg.type === 'ENABLE_ASSIST') {
      enableAssist().then(function (ok) { sendResponse({ ok }) })
      return true
    }
    if (msg.type === 'DISABLE_ASSIST') {
      disableAssist().then(loginDetectOn).then(function (other) { sendResponse({ ok: true, release: !other }) })
      return true
    }
    if (msg.type === 'UNHIDE_ASSIST') {
      chrome.storage.local.remove(HIDDEN_KEY).catch(function () {}).then(function () { sendResponse({ ok: true }) })
      return true
    }
    if (msg.type === 'SITE_INDEX' && Array.isArray(msg.hashes)) {
      siteIndex = new Set(msg.hashes)
      chrome.storage.local.set({ [INDEX_KEY]: msg.hashes }).catch(function () {})
      sendResponse({ ok: true })
      return
    }
    // 侧边栏判定「本页没收藏」后清掉了角标：改由这里补上「存过这个网站」的弱提示
    if (msg.type === 'BADGE_REFRESH' && msg.tabId != null) {
      chrome.tabs.get(msg.tabId).then(function (tab) {
        if (tab && tab.url) refreshSiteBadge(tab.id, tab.url)
      }).catch(function () {})
      sendResponse({ ok: true })
      return
    }
  }
  if (msg.type === 'GET_CURRENT_TAB' && page === 'sidepanel.html') {
    chrome.tabs.query({ active: true, currentWindow: true }).then(async function (tabs) {
      const tab = tabs && tabs[0]
      if (!tab) { sendResponse(null); return }
      const meta = await extractTabMeta(tab)
      sendResponse({
        id: tab.id,
        url: tab.url,
        title: meta.title || tab.title,
        description: meta.description,
        keywords: meta.keywords,
        selection: meta.selection,
        icon: meta.icon,
        favIconUrl: tab.favIconUrl,
        videoTime: meta.videoTime,
        currentSubtitle: meta.currentSubtitle,
      })
    }).catch(function () {
      sendResponse(null)
    })
    return true
  }

  if (msg.type === 'PANEL_READY' && page === 'sidepanel.html') {
    const p = pendingSave
    pendingSave = null
    const c = pendingCredential
    pendingCredential = null
    sendResponse({
      save: p && Date.now() - p.at < PENDING_SAVE_TTL_MS ? p.save : null,
      credential: c && Date.now() - c.at < CREDENTIAL_TTL_MS ? c.credential : null,
    })
  }
})
