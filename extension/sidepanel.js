// sidepanel.js — 与链侧边栏（2.0 起：iframe 壳）
//
// 侧边栏只做这几件事：嵌入主站 /app?mode=panel、把当前标签页推给主站、根据主站回报设置角标；
// 2.1 起还负责「在网页上保存密码」的浏览器权限申请 / 撤销，并把用户确认保存的网站登录转交主站；
// 2.1.1 起还负责「从浏览器书签导入」（点击时才申请读取书签权限）与「划词保存 + 已收藏提示」的开关。
// 书签的读写、登录、加密、同步、AI 预填全部在主站 iframe 内完成，扩展不再直连数据库。
// 协议见 panel-bridge.js（与主站 src/lib/extPanel.ts 对应）。

import {
  APP_ORIGIN as PRODUCTION_ORIGIN,
  appPanelUrl,
  BOOKMARK_PERMISSIONS,
  buildCaps,
  flattenBookmarkTree,
  buildTabPayload,
  parseAppMessage,
  resolveAppOrigin,
  sameUrl,
  SITE_ORIGINS,
  toAppMessage,
} from './panel-bridge.js'
import { passwordFillInTab } from './password-fill.js'
import { readVisibleCaptions } from './visible-captions.js'

if (typeof globalThis.chrome === 'undefined' && typeof globalThis.browser !== 'undefined') {
  globalThis.chrome = globalThis.browser
}

const APP_ORIGIN = resolveAppOrigin(location.search)
/** 主站超过该时长没握手（离线 / 被拦截 / 服务异常）就显示兜底页 */
const READY_TIMEOUT_MS = 15000

const frame = document.getElementById('app')
const loadingEl = document.getElementById('loading')
const offlineEl = document.getElementById('offline')

let ready = false
let readyTimer = null
let pushTimer = null
/** 每次推送当前页递增；异步读取返回时序号已变（期间有更新的推送或保存）则丢弃，防旧结果覆盖新页面 */
let pushSeq = 0
let fillRequest = null
let fillSequence = 0
/** 最近推给主站的页面（含快捷键保存的页面）：主站回报 matched 时按网址找回标签页设角标 */
const recentPushed = []
/** 主站卡片当前显示的页面「标签页|网址」；内部页为空串。用来判断要不要先推一份基本信息 */
let shownPage = ''
const RECENT_MAX = 8

function msg(key) {
  try { return chrome.i18n.getMessage(key) || '' } catch (_) { return '' }
}

function localize() {
  document.title = msg('ext_name') || document.title
  frame.title = document.title
  document.documentElement.lang = (msg('@@ui_locale') || 'zh_CN').replace('_', '-')
  for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = msg(el.getAttribute('data-i18n'))
  document.getElementById('openSite').href = APP_ORIGIN + '/app'
}

function showLoading() {
  loadingEl.hidden = false
  offlineEl.hidden = true
}

function showOffline() {
  if (ready) return
  loadingEl.hidden = true
  offlineEl.hidden = false
}

function loadApp() {
  fillRequest = null
  fillSequence++
  ready = false
  showLoading()
  clearTimeout(readyTimer)
  readyTimer = setTimeout(showOffline, READY_TIMEOUT_MS)
  frame.src = appPanelUrl(APP_ORIGIN)
}

function post(message) {
  if (!frame.contentWindow) return
  frame.contentWindow.postMessage(message, APP_ORIGIN)
}

async function takePasswordFill(noticeWindowId) {
  if (!ready || APP_ORIGIN !== PRODUCTION_ORIGIN) return
  try {
    const { id: windowId } = await chrome.windows.getCurrent()
    if (noticeWindowId != null && noticeWindowId !== windowId) return
    const seq = fillSequence
    const request = await chrome.runtime.sendMessage({ type: 'PANEL_TAKE_FILL', windowId })
    if (!request || !ready || seq !== fillSequence) return
    const currentSequence = ++fillSequence
    fillRequest = null
    if (!request.documentId) {
      post(toAppMessage('fill-result', { ok: false }))
      return
    }
    const tab = await chrome.tabs.get(request.tabId)
    if (currentSequence !== fillSequence || !tab.active || tab.incognito || tab.windowId !== windowId ||
        tab.url !== request.url || Date.now() >= request.expiresAt) return
    fillRequest = { ...request, windowId }
    post(toAppMessage('fill-request', {
      id: request.id, origin: new URL(request.url).origin, expiresAt: request.expiresAt,
    }))
  } catch (_) {}
}

async function applyPasswordFill(message) {
  const request = fillRequest
  if (!request || request.id !== message.id) {
    post(toAppMessage('fill-result', { ok: false }))
    return
  }
  fillRequest = null
  let ok = false
  const seq = fillSequence
  try {
    const tab = await chrome.tabs.get(request.tabId)
    const panelWindow = await chrome.windows.getCurrent()
    if (seq === fillSequence && panelWindow.id === request.windowId && panelWindow.focused &&
        tab.active && !tab.incognito && tab.windowId === request.windowId &&
        tab.url === request.url && Date.now() < request.expiresAt) {
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId: tab.id, documentIds: [request.documentId] },
        func: passwordFillInTab,
        args: [request, { username: message.username, password: message.password }],
      })
      ok = injection?.result === true
    }
  } catch (_) {}
  post(toAppMessage('fill-result', { ok }))
}

async function getVisibleCaptions(message) {
  let captions = null
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (tab?.id != null && tab.url === message.url && !tab.incognito) {
      const [injection] = await chrome.scripting.executeScript({
        target: { tabId: tab.id, frameIds: [0] },
        func: readVisibleCaptions,
        args: [message.url],
      })
      const current = await chrome.tabs.get(tab.id)
      if (current.active && current.url === message.url) captions = injection?.result || null
    }
  } catch (_) {}
  post(toAppMessage('captions-result', { id: message.id, captions }))
}

function pageKey(tab, payload) {
  return payload ? tab.id + '|' + payload.url : ''
}

function sendTab(tabId, payload) {
  pushSeq++
  shownPage = pageKey({ id: tabId }, payload)
  if (payload && tabId) {
    recentPushed.unshift({ tabId, url: payload.url })
    if (recentPushed.length > RECENT_MAX) recentPushed.length = RECENT_MAX
  }
  post(toAppMessage('tab', { tab: payload }))
}

/**
 * 读当前标签页并推给主站，分两步：
 * 1. 换了页面就先推浏览器已知的网址和标题，卡片立刻可用，不等网页响应（网页卡住时第 2 步会等很久）；
 * 2. 再推现场提取的简介、划词等（由 background 统一执行）。同一页重读时跳过第 1 步，免得标题来回变。
 */
async function pushCurrentTab() {
  if (!ready) return
  let seq = ++pushSeq
  let tab = null
  try {
    const [current] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (seq !== pushSeq) return
    const basic = buildTabPayload(current, null)
    if (pageKey(current, basic) !== shownPage) {
      sendTab(current && current.id, basic)
      seq = pushSeq
    }
  } catch (_) {
    if (seq !== pushSeq) return
  }
  try { tab = await chrome.runtime.sendMessage({ type: 'GET_CURRENT_TAB' }) } catch (_) { tab = null }
  if (seq !== pushSeq) return
  sendTab(tab && tab.id, buildTabPayload(tab, tab))
}

/**
 * 侧边栏开着时又点了工具栏图标：这次点击刚让扩展能读到当前页，卡片不是它就刷新；
 * 已经是它，说明用户想收起侧边栏（与以前「再点一次关闭」一致）。
 */
async function onIconClicked(windowId) {
  if (!ready) return
  try {
    if ((await chrome.windows.getCurrent()).id !== windowId) return
    const [current] = await chrome.tabs.query({ active: true, currentWindow: true })
    if (pageKey(current, buildTabPayload(current, null)) === shownPage) window.close()
    else pushCurrentTab()
  } catch (_) {}
}

function schedulePush() {
  clearTimeout(pushTimer)
  pushTimer = setTimeout(pushCurrentTab, 150)
}

function setBadge(tabId, saved) {
  if (!tabId || !chrome.action || !chrome.action.setBadgeText) return
  const done = chrome.action.setBadgeText({ tabId, text: saved ? '✓' : '' }).catch(function () {})
  if (saved && chrome.action.setBadgeBackgroundColor) {
    chrome.action.setBadgeBackgroundColor({ tabId, color: '#122E8A' }).catch(function () {})
  }
  // 本页没收藏：让后台按「存过这个网站」补弱提示（功能没开时后台什么也不做）
  if (!saved) done.then(function () { chrome.runtime.sendMessage({ type: 'BADGE_REFRESH', tabId }).catch(function () {}) })
}

const EXT_VERSION = (function () { try { return chrome.runtime.getManifest().version } catch (_) { return '' } })()

/** 告诉主站本扩展支持「在网页上保存密码」，以及当前是否已开启（登录识别脚本已注册） */
function sendCaps() {
  chrome.runtime.sendMessage({ type: 'LOGIN_DETECT_STATE' }).then(function (res) {
    const assist = { on: !!(res && res.assistOn), hidden: (res && res.assistHidden) || 0 }
    post(toAppMessage('caps', { caps: buildCaps(!!(res && res.on), EXT_VERSION, assist) }))
  }).catch(function () {
    post(toAppMessage('caps', { caps: buildCaps(false, EXT_VERSION) }))
  })
}

function sendConsent(granted, source) {
  post(toAppMessage('consent', { granted: granted, version: EXT_VERSION, source: source }))
}

/**
 * 主站同意弹窗里点了「同意并开启」：必须在收到消息时同步申请权限——借的是用户在主站 iframe 里的那次点击，
 * 中间有任何 await 都会被浏览器判为「非用户操作」而拒绝（P0b 实测）。
 */
function onConsentRequest() {
  let request
  try {
    request = chrome.permissions.request({ origins: SITE_ORIGINS })
  } catch (_) {
    sendConsent(false, 'dialog')
    return
  }
  request.then(function (granted) {
    if (!granted) { sendConsent(false, 'dialog'); return }
    return chrome.runtime.sendMessage({ type: 'ENABLE_LOGIN_DETECT' }).then(function (res) {
      sendConsent(!!(res && res.ok), 'dialog')
    })
  }).catch(function () { sendConsent(false, 'dialog') })
}

/** 用户在与链里关闭功能（或与链没能记下同意）：停止识别并交还浏览器权限 */
function onConsentRevoke() {
  chrome.runtime.sendMessage({ type: 'DISABLE_LOGIN_DETECT' }).catch(function () { return null }).then(function (res) {
    // 划词保存还开着时保留「读取所有网站」权限
    if (res && res.release === false) return
    return chrome.permissions.remove({ origins: SITE_ORIGINS }).catch(function () {})
  }).then(sendCaps)
}

// ── 2.1.1 从浏览器书签导入 ──

function sendBrowserBookmarks(result) {
  post(toAppMessage('browser-bookmarks', result))
}

/**
 * 主站里点了「从浏览器书签导入」：同步申请读取书签权限（同样借这次点击，不能先 await），
 * 授权后读出整棵书签树、展开成列表交给主站，由主站确认后按导入流程合并（同网址跳过）。
 */
function onBookmarksRequest() {
  let request
  try {
    request = chrome.permissions.request({ permissions: BOOKMARK_PERMISSIONS })
  } catch (_) {
    sendBrowserBookmarks({ ok: false, reason: 'unsupported' })
    return
  }
  request.then(function (granted) {
    if (!granted) { sendBrowserBookmarks({ ok: false, reason: 'denied' }); return }
    return chrome.bookmarks.getTree().then(function (tree) {
      const r = flattenBookmarkTree(tree)
      sendBrowserBookmarks({ ok: true, items: r.items, total: r.total })
    })
  }).catch(function () { sendBrowserBookmarks({ ok: false, reason: 'error' }) })
}

// ── 2.1.1 划词保存 + 已收藏提示 ──

function sendAssist(on, source) {
  post(toAppMessage('assist', { on: on, source: source }))
}

/** 开启：同步申请「读取所有网站」（与保存密码共用这项可选权限，已授予时浏览器不再弹框） */
function onAssistEnable() {
  let request
  try {
    request = chrome.permissions.request({ origins: SITE_ORIGINS })
  } catch (_) {
    sendAssist(false, 'dialog')
    return
  }
  request.then(function (granted) {
    if (!granted) { sendAssist(false, 'dialog'); return }
    return chrome.runtime.sendMessage({ type: 'ENABLE_ASSIST' }).then(function (res) {
      sendAssist(!!(res && res.ok), 'dialog')
    })
  }).catch(function () { sendAssist(false, 'dialog') }).then(sendCaps)
}

function onAssistDisable() {
  chrome.runtime.sendMessage({ type: 'DISABLE_ASSIST' }).catch(function () { return null }).then(function (res) {
    if (res && res.release === false) return
    return chrome.permissions.remove({ origins: SITE_ORIGINS }).catch(function () {})
  }).then(sendCaps)
}

function sendCredential(credential) {
  post(toAppMessage('credential', { credential: credential }))
}

/** 快捷键 / 右键菜单触发的保存：先把那一页推过去，再让主站打开保存弹窗 */
function performSave(save) {
  sendTab(save.tabId, save.tab)
  post(toAppMessage('save'))
}

window.addEventListener('message', function (e) {
  if (e.source !== frame.contentWindow) return
  const m = parseAppMessage(e.origin, e.data, APP_ORIGIN)
  if (!m) return
  if (m.type === 'ready') {
    ready = true
    // 主站刚加载（含在侧边栏里刷新）：卡片还是空的
    shownPage = ''
    clearTimeout(readyTimer)
    loadingEl.hidden = true
    offlineEl.hidden = true
    // 侧边栏是被快捷键 / 右键菜单拉起时，background 里有一条待处理的保存
    sendCaps()
    void takePasswordFill()
    chrome.runtime.sendMessage({ type: 'PANEL_READY' }).then(function (res) {
      if (res && res.save && res.save.tab) performSave(res.save)
      else pushCurrentTab()
      // 侧边栏是被网页提示框里的「保存」拉起的：领取那条登录
      if (res && res.credential) sendCredential(res.credential)
    }).catch(function () { pushCurrentTab() })
  } else if (m.type === 'matched') {
    const hit = recentPushed.find(function (p) { return sameUrl(p.url, m.url) })
    if (hit) setBadge(hit.tabId, m.saved)
  } else if (m.type === 'consent-request') {
    onConsentRequest()
  } else if (m.type === 'consent-revoke') {
    onConsentRevoke()
  } else if (m.type === 'bookmarks-request') {
    onBookmarksRequest()
  } else if (m.type === 'assist-enable') {
    onAssistEnable()
  } else if (m.type === 'assist-disable') {
    onAssistDisable()
  } else if (m.type === 'assist-unhide') {
    chrome.runtime.sendMessage({ type: 'UNHIDE_ASSIST' }).catch(function () {}).then(sendCaps)
  } else if (m.type === 'site-index') {
    chrome.runtime.sendMessage({ type: 'SITE_INDEX', hashes: m.hashes }).catch(function () {})
  } else if (m.type === 'fill-apply') {
    void applyPasswordFill(m)
  } else if (m.type === 'captions-request') {
    void getVisibleCaptions(m)
  }
})

// background 在侧边栏已打开时直接转发保存请求；主站未就绪则回 false，由 PANEL_READY 补取
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!sender || sender.id !== chrome.runtime.id) return
  if (message?.type === 'PANEL_FILL_AVAILABLE' && !sender.tab) {
    void takePasswordFill(message.windowId)
  } else if (message?.type === 'PANEL_ICON_CLICKED' && !sender.tab) {
    void onIconClicked(message.windowId)
  } else if (message && message.type === 'PANEL_SAVE' && message.save && message.save.tab) {
    if (!ready) { sendResponse({ ok: false }); return }
    performSave(message.save)
    sendResponse({ ok: true })
  } else if (message && message.type === 'PANEL_CREDENTIAL' && message.credential) {
    if (!ready) { sendResponse({ ok: false }); return }
    sendCredential(message.credential)
    sendResponse({ ok: true })
  } else if (message && message.type === 'LOGIN_DETECT_REVOKED') {
    // 用户在浏览器扩展设置里撤了权限
    sendConsent(false, 'browser')
    sendCaps()
  } else if (message && message.type === 'ASSIST_REVOKED') {
    sendAssist(false, 'browser')
    sendCaps()
  }
})

if (chrome.tabs && chrome.tabs.onActivated) {
  chrome.tabs.onActivated.addListener(function ({ windowId }) {
    if (fillRequest?.windowId === windowId) {
      fillRequest = null
      fillSequence++
    }
    schedulePush()
  })
}
if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener(function (tabId, changeInfo, tab) {
    if (fillRequest?.tabId === tabId && (changeInfo.url || changeInfo.status === 'loading')) {
      fillRequest = null
      fillSequence++
    }
    // 单页应用换视频时网址先变、标题和简介后到：标题变了也要重读
    if (tab && tab.active && (changeInfo.status === 'complete' || changeInfo.url || changeInfo.title)) schedulePush()
  })
}

document.getElementById('retry').addEventListener('click', loadApp)
localize()
loadApp()
