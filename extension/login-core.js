// extension/login-core.js — 登录表单识别（纯函数，只读 DOM，不发消息）
//
// 与 login-detect.js 一起由后台在用户同意后动态注册为内容脚本（经典脚本，不能用 ES module），
// 所以挂在 globalThis.__ulinkLoginCore 上；vitest 用 jsdom 直接加载本文件测试。
//
// 只识别「登录」：
// - 恰好一个有内容的密码框；两个及以上（注册 / 改密码）或 autocomplete="new-password" 一律不算；
// - 用户名取同一表单里、密码框之前最近的一个有内容的账号类输入框（优先 autocomplete=username / email）。
;(function () {
  'use strict'

  var USERNAME_TYPES = ['email', 'text', 'tel', '']

  function isUsernameInput(el) {
    if (!el || el.tagName !== 'INPUT' || el.disabled) return false
    var type = (el.getAttribute('type') || '').toLowerCase()
    return USERNAME_TYPES.indexOf(type) !== -1 && typeof el.value === 'string' && el.value.trim() !== ''
  }

  /**
   * 在 root（表单或整个文档）里找一组登录凭据。
   * preferPassword：触发提交的那个密码框（可选）。
   * 返回 { username, password } 或 null。
   */
  function findLoginFields(root, preferPassword) {
    if (!root || typeof root.querySelectorAll !== 'function') return null
    var all = Array.prototype.slice.call(root.querySelectorAll('input[type="password" i]'))
    var filled = all.filter(function (el) { return !el.disabled && el.value })
    if (filled.length !== 1) return null
    var pw = preferPassword && filled.indexOf(preferPassword) !== -1 ? preferPassword : filled[0]
    if ((pw.getAttribute('autocomplete') || '').toLowerCase().indexOf('new-password') !== -1) return null

    var inputs = Array.prototype.slice.call(root.querySelectorAll('input'))
    var before = inputs.slice(0, inputs.indexOf(pw)).filter(isUsernameInput)
    if (!before.length) return null
    var hinted = before.filter(function (el) {
      var ac = (el.getAttribute('autocomplete') || '').toLowerCase()
      return ac.indexOf('username') !== -1 || ac.indexOf('email') !== -1
    })
    var user = (hinted.length ? hinted[hinted.length - 1] : before[before.length - 1]).value.trim()
    if (!user || user.length > 256 || pw.value.length > 1024) return null
    return { username: user, password: pw.value }
  }

  /** 页面里任意一个有内容的密码框所在的范围：有表单用表单，否则整个文档（单页应用常不用 form） */
  function loginRootFor(el, doc) {
    var form = el && el.closest ? el.closest('form') : null
    return form || doc
  }

  globalThis.__ulinkLoginCore = { findLoginFields: findLoginFields, loginRootFor: loginRootFor }
})()
