// extension/login-detect.js — 网页登录识别 + 「保存到与链？」提示框（2.1）
//
// 只在用户于与链里单独同意、并给了浏览器「读取所有网站」的可选权限后，由后台动态注册（见 background.js）。
// 流程：
// 1. 用户提交登录（表单提交 / 点登录按钮 / 在密码框按回车）时读出用户名与密码，交给后台暂存在内存里；
// 2. 页面跳转后（或单页应用 1.5 秒后仍在本页），向后台询问这个标签页有没有待确认的登录，有就弹提示框；
// 3. 提示框是扩展自己的页面（login-prompt.html），网页读不到里面的内容；它只显示网站域名与用户名。
// 不读浏览历史、不在用户未提交登录时读取任何输入框。
;(function () {
  'use strict'
  if (window.__ulinkLoginDetect) return
  window.__ulinkLoginDetect = true
  // 只在顶层页面工作：跨域 iframe 里的登录框（第三方登录弹层等）不识别
  if (window.top !== window) return

  var core = globalThis.__ulinkLoginCore
  if (!core) return
  var api = globalThis.chrome || globalThis.browser

  var lastSent = ''
  var host = null

  function send(message) {
    try { return api.runtime.sendMessage(message).catch(function () { return null }) } catch (_) { return Promise.resolve(null) }
  }

  /** 读出一组登录并交给后台；同一组只发一次 */
  function capture(fromEl) {
    var root = core.loginRootFor(fromEl, document)
    var preferred = fromEl && fromEl.matches && fromEl.matches('input[type="password" i]') ? fromEl : null
    var found = core.findLoginFields(root, preferred)
    if (!found) return
    var key = found.username + '\n' + found.password
    if (key === lastSent) return
    lastSent = key
    send({ type: 'LOGIN_CAPTURED', username: found.username, password: found.password })
    // 单页应用登录后往往不跳转：稍后在本页询问一次
    setTimeout(checkPending, 1500)
  }

  function checkPending() {
    send({ type: 'LOGIN_PENDING' }).then(function (res) {
      if (res && res.show) showPrompt()
    })
  }

  function showPrompt() {
    if (host) return
    host = document.createElement('div')
    host.setAttribute('data-ulink-login-prompt', '')
    // 封闭的 shadow root：网页脚本拿不到里面的 iframe 引用，样式也不会被网页样式影响
    var shadow = host.attachShadow({ mode: 'closed' })
    var frame = document.createElement('iframe')
    // 地址里不带任何用户名 / 网址：提示框自己向后台要（网页能读到 iframe 的 src 属性）
    frame.src = api.runtime.getURL('login-prompt.html')
    frame.setAttribute('title', 'ulink')
    frame.style.cssText = 'position:fixed;top:12px;right:12px;width:360px;height:172px;max-width:calc(100vw - 24px);' +
      'border:0;border-radius:12px;box-shadow:0 8px 28px rgba(0,0,0,.22);z-index:2147483647;background:transparent;color-scheme:normal;'
    shadow.appendChild(frame)
    document.documentElement.appendChild(host)
  }

  function closePrompt() {
    if (host && host.parentNode) host.parentNode.removeChild(host)
    host = null
  }

  // 表单提交（含脚本调用 requestSubmit）
  document.addEventListener('submit', function (e) {
    var form = e.target
    if (!form || !form.querySelector) return
    var pw = form.querySelector('input[type="password" i]')
    if (pw) capture(pw)
  }, true)

  // 点「登录」按钮：很多单页应用不用 form 提交
  document.addEventListener('click', function (e) {
    var btn = e.target && e.target.closest ? e.target.closest('button, input[type="submit" i], input[type="button" i], [role="button"]') : null
    if (!btn) return
    var root = core.loginRootFor(btn, document)
    var pw = root.querySelector('input[type="password" i]')
    if (pw && pw.value) capture(pw)
  }, true)

  // 在密码框里按回车
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return
    var el = e.target
    if (el && el.matches && el.matches('input[type="password" i]') && el.value) capture(el)
  }, true)

  api.runtime.onMessage.addListener(function (msg) {
    if (msg && msg.type === 'LOGIN_PROMPT_CLOSE') closePrompt()
  })

  // 登录后跳转到的新页面：看有没有待确认的登录。上一页的登录可能还在送往后台的路上，稍后再问一次
  checkPending()
  setTimeout(checkPending, 1200)
})()
