// login-prompt.js — 网页上的「保存密码到与链？」提示框（扩展页面，嵌在网页里，网页读不到内容）
//
// 只显示网站域名与用户名（向后台要，不从地址栏参数读）。点「保存」时必须在点击里同步打开侧边栏
// （P0 实测：提示框 iframe 里点击后直接 sidePanel.open 可行，延迟或无点击会被浏览器拒绝），
// 然后让后台把这条登录交给侧边栏里的与链，由与链加密保存。

if (typeof globalThis.chrome === 'undefined' && typeof globalThis.browser !== 'undefined') {
  globalThis.chrome = globalThis.browser
}

function msg(key) {
  try { return chrome.i18n.getMessage(key) || '' } catch (_) { return '' }
}

document.documentElement.lang = (msg('@@ui_locale') || 'zh_CN').replace('_', '-')
for (const el of document.querySelectorAll('[data-i18n]')) el.textContent = msg(el.getAttribute('data-i18n'))

/** 所在标签页（预先取好：点击时要同步调用 sidePanel.open，不能先 await） */
let tabId = null
let windowId = null

function dismiss(never) {
  chrome.runtime.sendMessage({ type: 'PROMPT_DISMISS', never: never === true }).catch(() => {})
}

/** 在点击里同步打开侧边栏 */
function openPanel() {
  try {
    if (chrome.sidePanel && typeof chrome.sidePanel.open === 'function') {
      // 侧边栏是全局面板（manifest 的 default_path），与 background.openPanel 一样按窗口打开
      const target = windowId != null ? { windowId } : { tabId }
      chrome.sidePanel.open(target).catch(() => {})
      return
    }
    // Firefox：sidebar_action
    if (globalThis.browser && globalThis.browser.sidebarAction) globalThis.browser.sidebarAction.open().catch(() => {})
  } catch (_) { /* 打不开时后台仍会暂存，用户手动打开侧边栏即可领取 */ }
}

document.getElementById('save').addEventListener('click', () => {
  openPanel()
  chrome.runtime.sendMessage({ type: 'PROMPT_SAVE' }).catch(() => {})
})
document.getElementById('later').addEventListener('click', () => dismiss(false))
document.getElementById('never').addEventListener('click', () => dismiss(true))
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') dismiss(false) })

chrome.tabs.getCurrent().then((t) => {
  if (t) { tabId = t.id; windowId = t.windowId }
}).catch(() => {})

chrome.runtime.sendMessage({ type: 'PROMPT_INFO' }).then((info) => {
  if (!info || !info.host) { dismiss(false); return }
  document.getElementById('host').textContent = info.host
  document.getElementById('user').textContent = info.username
}).catch(() => dismiss(false))
