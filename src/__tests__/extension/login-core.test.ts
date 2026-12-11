/**
 * extension/login-core.js — 登录表单识别（jsdom 直接加载内容脚本源码）
 */
import { describe, it, expect, beforeAll } from 'vitest'
import fs from 'fs'
import path from 'path'

type Core = {
  findLoginFields: (root: ParentNode, prefer?: Element | null) => { username: string; password: string } | null
  loginRootFor: (el: Element | null, doc: Document) => ParentNode
}
let core: Core

beforeAll(() => {
  const src = fs.readFileSync(path.resolve('extension', 'login-core.js'), 'utf8')
  // 内容脚本是经典脚本：执行后挂在 globalThis.__ulinkLoginCore
  new Function(src)()
  core = (globalThis as unknown as { __ulinkLoginCore: Core }).__ulinkLoginCore
})

function form(html: string): HTMLFormElement {
  document.body.innerHTML = `<form>${html}</form>`
  return document.querySelector('form')!
}
function fill(sel: string, v: string) { (document.querySelector(sel) as HTMLInputElement).value = v }

describe('findLoginFields', () => {
  it('普通登录：邮箱 + 密码', () => {
    const f = form('<input type="email" id="u"><input type="password" id="p">')
    fill('#u', ' me@x.com '); fill('#p', ' s3cret ')
    expect(core.findLoginFields(f)).toEqual({ username: 'me@x.com', password: ' s3cret ' })
  })

  it('用户名框没写 type（默认 text）也认', () => {
    const f = form('<input id="u"><input type="password" id="p">')
    fill('#u', 'alice'); fill('#p', 'pw')
    expect(core.findLoginFields(f)).toEqual({ username: 'alice', password: 'pw' })
  })

  it('有多个文本框时优先 autocomplete=username，否则取密码框前最近的一个', () => {
    const f = form('<input id="search" value="x"><input id="u" autocomplete="username"><input id="other"><input type="password" id="p">')
    fill('#u', 'alice'); fill('#other', 'captcha'); fill('#p', 'pw')
    expect(core.findLoginFields(f)?.username).toBe('alice')
    const g = form('<input id="a"><input id="b"><input type="password" id="p">')
    fill('#a', 'first'); fill('#b', 'second'); fill('#p', 'pw')
    expect(core.findLoginFields(g)?.username).toBe('second')
  })

  it('注册 / 改密码：两个有内容的密码框不算', () => {
    const f = form('<input id="u"><input type="password" id="p1"><input type="password" id="p2">')
    fill('#u', 'alice'); fill('#p1', 'pw'); fill('#p2', 'pw')
    expect(core.findLoginFields(f)).toBeNull()
  })

  it('autocomplete=new-password（注册）不算', () => {
    const f = form('<input id="u"><input type="password" id="p" autocomplete="new-password">')
    fill('#u', 'alice'); fill('#p', 'pw')
    expect(core.findLoginFields(f)).toBeNull()
  })

  it('没填密码、没有用户名、用户名在密码框之后都不算', () => {
    const a = form('<input id="u"><input type="password" id="p">')
    fill('#u', 'alice')
    expect(core.findLoginFields(a)).toBeNull()
    const b = form('<input type="password" id="p">')
    fill('#p', 'pw')
    expect(core.findLoginFields(b)).toBeNull()
    const c = form('<input type="password" id="p"><input id="u">')
    fill('#p', 'pw'); fill('#u', 'alice')
    expect(core.findLoginFields(c)).toBeNull()
  })

  it('隐藏字段、复选框不当用户名', () => {
    const f = form('<input type="hidden" value="csrf"><input type="checkbox" value="on"><input type="password" id="p">')
    fill('#p', 'pw')
    expect(core.findLoginFields(f)).toBeNull()
  })

  it('密码超长（>1024）不收', () => {
    const f = form('<input id="u"><input type="password" id="p">')
    fill('#u', 'alice'); fill('#p', 'x'.repeat(1025))
    expect(core.findLoginFields(f)).toBeNull()
  })
})

describe('loginRootFor', () => {
  it('在表单里用表单，不在表单里（单页应用）用整个文档', () => {
    document.body.innerHTML = '<form><button id="in"></button></form><div><button id="out"></button></div>'
    expect(core.loginRootFor(document.getElementById('in'), document)).toBe(document.querySelector('form'))
    expect(core.loginRootFor(document.getElementById('out'), document)).toBe(document)
  })
})
