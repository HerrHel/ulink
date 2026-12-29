// @vitest-environment-options {"url":"https://example.com/login"}
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
// @ts-expect-error 扩展注入函数仅供浏览器直接加载。
import { passwordFillInTab } from '../../../extension/password-fill.js'
import { parseAppMessage, toAppMessage } from '../../../extension/panel-bridge.js'
import { credentialOrigin, parseInboundMessage } from '../../lib/extPanel.js'

const id = '4d9940d6-759d-48fe-8c51-69bbc3263a70'
const credential = { username: 'alice', password: ' secret ' }
let request: { id: string; url: string; expiresAt: number }
let password: HTMLInputElement
let username: HTMLInputElement

describe('扩展代填', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    document.body.innerHTML = '<form method="post" action="/session"><input autocomplete="username"><input type="password" autocomplete="current-password"></form>'
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    username = document.querySelector('input')!
    password = document.querySelector('input[type="password"]')!
    for (const input of [password, username]) Object.defineProperty(input, 'checkVisibility', { value: () => true })
    password.focus()
    request = { id, url: location.href, expiresAt: Date.now() + 90_000 }
  })

  afterEach(() => {
    vi.runOnlyPendingTimers()
    vi.useRealTimers()
  })

  it('先绑定元素，随后只填写一次，保留密码空格并通知网页，但不按键、不点击、不提交', () => {
    const seen: string[] = []
    const forbidden = vi.fn()
    const form = password.form!
    form.addEventListener('input', e => seen.push(`input:${(e.target as HTMLInputElement).type}`))
    form.addEventListener('change', e => seen.push(`change:${(e.target as HTMLInputElement).type}`))
    for (const event of ['submit', 'click', 'keydown', 'keypress', 'keyup']) form.addEventListener(event, forbidden)
    expect(passwordFillInTab(request, null)).toBe(true)
    expect(password.value).toBe('')
    expect(seen).toEqual([])
    expect(passwordFillInTab(request, credential)).toBe(true)
    expect(password.value).toBe(credential.password)
    expect(username.value).toBe(credential.username)
    expect(seen).toEqual(['input:text', 'change:text', 'input:password', 'change:password'])
    expect(forbidden).not.toHaveBeenCalled()
    password.value = ''
    expect(passwordFillInTab(request, credential)).toBe(false)
  })

  it.each([
    ['formaction', 'https://elsewhere.example/'],
    ['formmethod', 'get'],
    ['formtarget', '_blank'],
  ])('图片按钮带 %s 时拒绝（form.elements 不含图片按钮）', (name, value) => {
    const inside = Object.assign(document.createElement('input'), { type: 'image' })
    password.form!.append(inside)
    expect(passwordFillInTab(request, null)).toBe(true)
    inside.setAttribute(name, value)
    expect(passwordFillInTab(request, null)).toBe(false)
    // 写在表单外、用 form 属性关联的同样算
    password.form!.id = 'login'
    inside.setAttribute('form', 'login')
    document.body.append(inside)
    expect(passwordFillInTab(request, null)).toBe(false)
    // 属于别的表单就不相干
    inside.setAttribute('form', 'other')
    expect(passwordFillInTab(request, null)).toBe(true)
  })

  it('网页在账号事件里改动提交目标或换掉密码框时，不写入密码', () => {
    expect(passwordFillInTab(request, null)).toBe(true)
    username.addEventListener('input', () => password.form!.setAttribute('action', 'https://elsewhere.example/'), { once: true })
    expect(passwordFillInTab(request, credential)).toBe(false)
    expect(password.value).toBe('')

    password.form!.setAttribute('action', '/session')
    username.value = ''
    expect(passwordFillInTab(request, null)).toBe(true)
    username.addEventListener('input', () => password.remove(), { once: true })
    expect(passwordFillInTab(request, credential)).toBe(false)
    expect(password.value).toBe('')
  })

  it.each([
    ['没写提交方式', (form: HTMLFormElement) => form.removeAttribute('method')],
    ['dialog', (form: HTMLFormElement) => form.setAttribute('method', 'dialog')],
    ['没有表单', (form: HTMLFormElement) => form.replaceWith(...form.childNodes)],
  ])('接受由脚本提交的登录框：%s', (_name, change) => {
    change(password.form!)
    password.focus()
    expect(passwordFillInTab(request, null)).toBe(true)
    expect(passwordFillInTab(request, credential)).toBe(true)
    expect(username.value).toBe(credential.username)
    expect(password.value).toBe(credential.password)
  })

  it('没有 autocomplete 时取密码框前最近的输入框，不碰验证码', () => {
    username.removeAttribute('autocomplete')
    const search = document.createElement('input')
    const captcha = document.createElement('input')
    for (const el of [search, captcha]) Object.defineProperty(el, 'checkVisibility', { value: () => true })
    username.before(search)
    password.after(captcha)
    expect(passwordFillInTab(request, null)).toBe(true)
    expect(passwordFillInTab(request, credential)).toBe(true)
    expect([search.value, username.value, captcha.value]).toEqual(['', credential.username, ''])
  })

  it('名为 action / method 的输入框不能遮住跨来源提交目标和 GET', () => {
    const form = password.form!
    form.insertAdjacentHTML('beforeend', '<input type="hidden" name="action"><input type="hidden" name="method">')
    expect(passwordFillInTab(request, null)).toBe(true)
    form.setAttribute('action', 'https://elsewhere.example/submit')
    expect(passwordFillInTab(request, null)).toBe(false)
    form.setAttribute('action', '/session')
    form.setAttribute('method', 'get')
    expect(passwordFillInTab(request, null)).toBe(false)
  })

  it('拒绝过期、被替换的表单、已填其他账号和修改提交目标', () => {
    expect(passwordFillInTab(request, null)).toBe(true)
    password.form!.action = 'https://elsewhere.example/submit'
    expect(passwordFillInTab(request, credential)).toBe(false)
    password.form!.action = '/session'
    expect(passwordFillInTab(request, null)).toBe(true)
    username.value = 'another-user'
    expect(passwordFillInTab(request, credential)).toBe(false)
    username.value = ''
    expect(passwordFillInTab(request, null)).toBe(true)
    vi.advanceTimersByTime(90_000)
    expect(passwordFillInTab(request, credential)).toBe(false)
    request.expiresAt += 90_000
    expect(passwordFillInTab(request, null)).toBe(true)
    password.replaceWith(password.cloneNode())
    expect(passwordFillInTab(request, credential)).toBe(false)
  })

  it('拒绝新密码、多密码框、GET 表单和不同文档 URL', () => {
    password.autocomplete = 'new-password'
    expect(passwordFillInTab(request, null)).toBe(false)
    password.autocomplete = 'current-password'
    const second = password.cloneNode()
    Object.defineProperty(second, 'checkVisibility', { value: () => true })
    password.after(second)
    expect(passwordFillInTab(request, null)).toBe(false)
    ;(second as HTMLElement).remove()
    password.form!.method = 'get'
    expect(passwordFillInTab(request, null)).toBe(false)
    password.form!.method = 'post'
    expect(passwordFillInTab({ ...request, url: 'https://example.com/other' }, null)).toBe(false)
  })
})

it('协议仅接受可信主站和 HTTPS 完整来源，保留密码原值', () => {
  const app = 'https://ulink.ren'
  const outbound = toAppMessage('fill-apply', { id, ...credential })
  expect(parseAppMessage(app, outbound, app)).toEqual({ type: 'fill-apply', id, ...credential })
  expect(parseAppMessage('https://elsewhere.example', outbound, app)).toBeNull()
  const inbound = toAppMessage('fill-request', { id, expiresAt: Date.now() + 10_000, origin: 'https://example.com:8443' })
  expect(parseInboundMessage(inbound)).toMatchObject({ type: 'fill-request', origin: 'https://example.com:8443' })
  expect(parseInboundMessage({ ...inbound, origin: 'http://example.com' })).toBeNull()
  expect(parseInboundMessage({ ...inbound, origin: 'https://example.com/login' })).toBeNull()
  expect(credentialOrigin('https://www.example.com/login')).not.toBe(credentialOrigin('https://example.com/login'))
  expect(credentialOrigin('https://example.com.evil.test')).not.toBe(credentialOrigin('https://example.com'))
  expect(credentialOrigin('https://example.com:8443/login')).not.toBe(credentialOrigin('https://example.com/login'))
})
