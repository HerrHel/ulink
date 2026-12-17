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

  it('先绑定元素，随后只填写一次，保留密码空格且不触发事件或提交', () => {
    const events = vi.fn()
    for (const event of ['input', 'change', 'submit']) password.form!.addEventListener(event, events)
    expect(passwordFillInTab(request, null)).toBe(true)
    expect(password.value).toBe('')
    expect(passwordFillInTab(request, credential)).toBe(true)
    expect(password.value).toBe(credential.password)
    expect(username.value).toBe(credential.username)
    expect(events).not.toHaveBeenCalled()
    password.value = ''
    expect(passwordFillInTab(request, credential)).toBe(false)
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
