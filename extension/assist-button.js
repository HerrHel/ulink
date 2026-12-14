// assist-button.js — 网页上的「存到与链」按钮（扩展页面，嵌在网页里，网页读不到内容）
//
// 点「存到与链」时必须在点击里同步打开侧边栏（与 login-prompt.js 相同，延迟会被浏览器拒绝），
// 再让后台向网页取选中的文字、交给侧边栏里的与链打开保存弹窗。「×」= 在此网站不再显示。

if (typeof globalThis.chrome === 'undefined' && typeof globalThis.browser !== 'undefined') {
  globalThis.chrome = globalThis.browser
}

function msg(key) {
  try { return chrome.i18n.getMessage(key) || '' } catch (_) { return '' }
}

document.documentElement.lang = (msg('@@ui_locale') || 'zh_CN').replace('_', '-')
for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = msg(el.getAttribute('data-i18n'))
for (const el of document.querySelectorAll('[data-i18n-title]')) {
  const text = msg(el.getAttribute('data-i18n-title'))
  el.title = text
  el.setAttribute('aria-label', text)
}

/** 所在标签页（预先取好：点击时要同步调用 sidePanel.open，不能先 await） */
let tabId = null
let windowId = null

function openPanel() {
  try {
    if (chrome.sidePanel && typeof chrome.sidePanel.open === 'function') {
      const target = windowId != null ? { windowId } : { tabId }
      chrome.sidePanel.open(target).catch(() => {})
      return
    }
    if (globalThis.browser && globalThis.browser.sidebarAction) globalThis.browser.sidebarAction.open().catch(() => {})
  } catch (_) { /* 打不开时后台会退回新标签页保存 */ }
}

document.getElementById('save').addEventListener('click', () => {
  openPanel()
  chrome.runtime.sendMessage({ type: 'ASSIST_SAVE' }).catch(() => {})
})
document.getElementById('hide').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'ASSIST_HIDE' }).catch(() => {})
})

chrome.tabs.getCurrent().then((t) => {
  if (t) { tabId = t.id; windowId = t.windowId }
}).catch(() => {})
