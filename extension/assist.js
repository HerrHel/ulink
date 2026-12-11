// extension/assist.js — 划词保存：选中文字时在旁边显示「存到与链」按钮（2.1.1）
//
// 只在用户于与链里开启「划词保存与已收藏提示」、并给了浏览器「读取所有网站」的可选权限后，由后台动态注册。
// - 按钮是扩展自己的页面（assist-button.html），放在封闭 shadow root 的 iframe 里，网页读不到也改不了；
// - 选中的文字只留在本页内存里，用户点了「存到与链」后台才来取（ASSIST_TAKE_SELECTION），否则不发送任何内容；
// - 输入框 / 可编辑区域里的选中不弹按钮；用户在此网站隐藏后本页立即停用。
;(function () {
  'use strict'
  if (window.__ulinkAssist) return
  window.__ulinkAssist = true
  if (window.top !== window) return

  var api = globalThis.chrome || globalThis.browser
  var MIN_LEN = 2
  var BTN_W = 176
  var BTN_H = 36

  var enabled = true
  var host = null
  var frame = null
  var lastText = ''
  var timer = null

  function send(message) {
    try { return api.runtime.sendMessage(message).catch(function () { return null }) } catch (_) { return Promise.resolve(null) }
  }

  /** 选区是否在输入框 / 可编辑区域里（写东西时不打扰） */
  function inEditable(node) {
    var el = node && node.nodeType === 1 ? node : node && node.parentElement
    if (!el || !el.closest) return false
    return !!el.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], [contenteditable="plaintext-only"]')
  }

  function hide() {
    if (host && host.parentNode) host.parentNode.removeChild(host)
    host = null
    frame = null
  }

  function show(rect) {
    if (!host) {
      host = document.createElement('div')
      host.setAttribute('data-ulink-assist', '')
      var shadow = host.attachShadow({ mode: 'closed' })
      frame = document.createElement('iframe')
      // 地址里不带选中的文字：按钮页面只负责「保存 / 隐藏」，文字由后台在点击后来取
      frame.src = api.runtime.getURL('assist-button.html')
      frame.setAttribute('title', 'ulink')
      frame.style.cssText = 'position:fixed;width:' + BTN_W + 'px;height:' + BTN_H + 'px;border:0;border-radius:10px;' +
        'box-shadow:0 4px 16px rgba(0,0,0,.2);z-index:2147483647;background:transparent;color-scheme:normal;'
      shadow.appendChild(frame)
      document.documentElement.appendChild(host)
    }
    var vw = document.documentElement.clientWidth || window.innerWidth
    var vh = document.documentElement.clientHeight || window.innerHeight
    var left = Math.min(Math.max(8, rect.right - BTN_W), vw - BTN_W - 8)
    var top = rect.bottom + 8
    if (top + BTN_H > vh - 8) top = Math.max(8, rect.top - BTN_H - 8)
    frame.style.left = left + 'px'
    frame.style.top = top + 'px'
  }

  function check() {
    if (!enabled) return
    var sel = window.getSelection ? window.getSelection() : null
    var text = sel && !sel.isCollapsed ? String(sel).trim() : ''
    if (text.length < MIN_LEN || inEditable(sel.anchorNode) || !sel.rangeCount) { lastText = ''; hide(); return }
    var rect = sel.getRangeAt(0).getBoundingClientRect()
    if (!rect || (!rect.width && !rect.height)) { lastText = ''; hide(); return }
    lastText = text.slice(0, 4000)
    show(rect)
  }

  function schedule() {
    clearTimeout(timer)
    timer = setTimeout(check, 120)
  }

  document.addEventListener('mouseup', function (e) {
    if (host && e.target === host) return
    schedule()
  }, true)
  document.addEventListener('keyup', function (e) {
    if (e.key === 'Escape') { hide(); return }
    if (e.shiftKey || e.key === 'Shift' || (e.key === 'a' && (e.ctrlKey || e.metaKey))) schedule()
  }, true)
  // 点到别处 / 滚动：收起（点在按钮里不会冒泡到网页）
  document.addEventListener('mousedown', function (e) {
    if (host && e.target !== host) hide()
  }, true)
  window.addEventListener('scroll', hide, true)
  window.addEventListener('blur', function () { /* 点进按钮 iframe 时也会失焦，不收起 */ })

  api.runtime.onMessage.addListener(function (msg, _sender, sendResponse) {
    if (!msg) return
    if (msg.type === 'ASSIST_TAKE_SELECTION') {
      var text = lastText
      lastText = ''
      hide()
      sendResponse({ text: text })
    } else if (msg.type === 'ASSIST_OFF') {
      enabled = false
      lastText = ''
      hide()
    }
  })

  // 用户在此网站隐藏过按钮：本页不工作
  send({ type: 'ASSIST_STATE' }).then(function (res) {
    if (res && res.hidden) { enabled = false; hide() }
  })
})()
