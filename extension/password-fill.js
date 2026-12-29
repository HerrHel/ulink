// 在隔离世界执行。预备时只记住表单节点，确认时才把一条凭据交给同一文档。
export function passwordFillInTab(request, credential) {
  const slot = Symbol.for('ulink.password-fill')
  const saved = globalThis[slot]
  delete globalThis[slot]
  const here = location.href
  if (window !== window.top || location.protocol !== 'https:' || location.hostname === 'ulink.ren' ||
      here !== request.url || Date.now() >= request.expiresAt || document.visibilityState !== 'visible') return false

  const target = inspect(credential ? saved?.input : document.activeElement)
  if (!target || target.input.value) return false

  if (!credential) {
    const entry = { id: request.id, ...target }
    globalThis[slot] = entry
    setTimeout(() => { if (globalThis[slot] === entry) delete globalThis[slot] }, request.expiresAt - Date.now())
    return true
  }
  const { input, username } = target
  if (saved.id !== request.id || !sameTarget(target) ||
      (input.maxLength >= 0 && credential.password.length > input.maxLength) ||
      (username && ((username.value && username.value !== credential.username) ||
        (username.maxLength >= 0 && credential.username.length > username.maxLength)))) return false

  if (username && !username.value && credential.username) {
    setValue(username, credential.username)
    // 网页的监听器会同步执行，可能改动表单。写入密码前重新核对目标。
    const current = inspect(input)
    if (location.href !== here || !current || input.value || !sameTarget(current)) return false
  }
  setValue(input, credential.password)
  return input.value === credential.password

  function sameTarget(current) {
    return saved.form === current.form && saved.username === current.username && saved.action === current.action
  }

  // 用原生 setter 写值，再派发输入事件，React / Vue 等页面才会收到新值。不派发按键、点击和提交。
  function setValue(field, value) {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(field, value)
    field.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText' }))
    field.dispatchEvent(new Event('change', { bubbles: true }))
  }

  /** 核对密码框与所属表单，返回可以代填的目标；不符合条件返回 null */
  function inspect(input) {
    if (!(input instanceof HTMLInputElement) || input.type !== 'password' || !usable(input) ||
        !['', 'on', 'off', 'current-password'].includes(hints(input).filter(hint => hint !== 'webauthn').join(' '))) return null
    const form = input.form
    let action = ''
    if (form) {
      // 读属性而非 form.action：表单里名为 action / method 的输入框会盖住同名属性。
      const method = (form.getAttribute('method') || '').trim().toLowerCase()
      // 没写提交方式或写 dialog 的表单由脚本提交，放行；明确写 GET 的会把密码带进网址，拒绝。
      if (!['', 'post', 'dialog'].includes(method)) return null
      if (!['', '_self'].includes(form.getAttribute('target') || '') ||
          (document.querySelector('base[target]') && !form.hasAttribute('target'))) return null
      let url
      try { url = new URL(form.getAttribute('action') || here, document.baseURI) } catch (_) { return null }
      if (url.origin !== location.origin || url.username || url.password) return null
      action = `${method} ${url.href}`
    }
    // 不用 form.elements：它不含图片按钮（input type=image），而图片按钮同样能用 formaction 把表单提交到别处。
    const controls = Array.from(document.querySelectorAll('input, button')).filter(el => !form || el.form === form)
    if (controls.filter(el => el instanceof HTMLInputElement && el.type === 'password' && usable(el)).length !== 1 ||
        controls.some(el => el.hasAttribute('formaction') || el.hasAttribute('formtarget') || el.hasAttribute('formmethod'))) return null
    // 账号框优先看 autocomplete，否则取密码框前面最近的一个；验证码一般在密码框后面。
    const before = controls.slice(0, controls.indexOf(input)).filter(el =>
      el instanceof HTMLInputElement && ['text', 'email', 'tel'].includes(el.type) && usable(el) &&
      !hints(el).includes('one-time-code'))
    const named = before.filter(el => hints(el).includes('username'))
    return { input, form, username: named.at(-1) || before.at(-1) || null, action }
  }

  function hints(field) {
    return field.autocomplete.split(/\s+/).filter(Boolean)
  }

  function usable(field) {
    return field.isConnected && !field.matches(':disabled') && !field.readOnly &&
      !field.closest('[hidden], [inert]') &&
      field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  }
}

export const FILL_TTL_MS = 90000
