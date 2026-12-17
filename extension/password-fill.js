// 在隔离世界执行。预备时只记住表单节点，确认时才把一条凭据交给同一文档。
export function passwordFillInTab(request, credential) {
  const slot = Symbol.for('ulink.password-fill')
  const saved = globalThis[slot]
  delete globalThis[slot]
  const here = location.href
  if (window !== window.top || location.protocol !== 'https:' || location.hostname === 'ulink.ren' ||
      here !== request.url || Date.now() >= request.expiresAt || document.visibilityState !== 'visible') return false

  const input = credential ? saved?.input : document.activeElement
  if (!(input instanceof HTMLInputElement) || input.type !== 'password' || !usable(input) || input.value ||
      !['', 'on', 'off', 'current-password'].includes(input.autocomplete)) return false
  const form = input.form
  if (!form || !form.isConnected || form.method !== 'post' || !['', '_self'].includes(form.target) ||
      (document.querySelector('base[target]') && !form.hasAttribute('target'))) return false
  const action = new URL(form.action, here)
  if (action.origin !== location.origin || action.username || action.password) return false
  const controls = Array.from(form.elements)
  if (controls.filter(el => el instanceof HTMLInputElement && el.type === 'password').length !== 1 ||
      controls.some(el => el.hasAttribute('formaction') || el.hasAttribute('formtarget') || el.hasAttribute('formmethod'))) return false
  const textInputs = controls.filter(el => el instanceof HTMLInputElement && ['text', 'email', 'tel'].includes(el.type) && usable(el))
  const named = textInputs.filter(el => el.autocomplete.split(' ').includes('username'))
  const username = named.length === 1 ? named[0] : textInputs.length === 1 ? textInputs[0] : null
  if (!username && textInputs.length) return false

  if (!credential) {
    const entry = { id: request.id, input, form, username, action: action.href }
    globalThis[slot] = entry
    setTimeout(() => { if (globalThis[slot] === entry) delete globalThis[slot] }, request.expiresAt - Date.now())
    return true
  }
  if (saved?.id !== request.id || saved.form !== form || saved.username !== username || saved.action !== action.href ||
      (input.maxLength >= 0 && credential.password.length > input.maxLength) ||
      (username && ((username.value && username.value !== credential.username) ||
        (username.maxLength >= 0 && credential.username.length > username.maxLength)))) return false

  // 调原生 setter，避免触发网页监听器。提交由用户在原页面完成。
  const setValue = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set
  if (username && !username.value) setValue.call(username, credential.username)
  setValue.call(input, credential.password)
  return true

  function usable(field) {
    return field.isConnected && !field.matches(':disabled') && !field.readOnly &&
      !field.closest('[hidden], [inert]') &&
      field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  }
}

export const FILL_TTL_MS = 90000
