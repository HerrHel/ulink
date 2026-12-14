/**
 * extension/panel-bridge.js — 侧边栏壳 ↔ 主站 iframe 协议纯函数
 */
import { describe, it, expect } from 'vitest'
import {
  APP_ORIGIN,
  appPanelUrl,
  buildCaps,
  buildTabPayload,
  hostOf,
  parseAppMessage,
  resolveAppOrigin,
  sameSiteHost,
  sameUrl,
  sanitizeCapturedLogin,
  toAppMessage,
} from '../../../extension/panel-bridge.js'
import { buildOutboundMessage, parseInboundMessage } from '../../lib/extPanel'

describe('resolveAppOrigin', () => {
  it('默认生产主站，只允许覆盖为本地调试地址', () => {
    expect(resolveAppOrigin('')).toBe('https://ulink.ren')
    expect(resolveAppOrigin('?app=http://localhost:4173')).toBe('http://localhost:4173')
    expect(resolveAppOrigin('?app=https://evil.example')).toBe(APP_ORIGIN)
    expect(resolveAppOrigin('?app=javascript:alert(1)')).toBe(APP_ORIGIN)
  })

  it('iframe 地址带侧栏模式参数', () => {
    expect(appPanelUrl('https://ulink.ren')).toBe('https://ulink.ren/app?mode=panel')
  })
})

describe('buildTabPayload', () => {
  it('内部页 / 拿不到网址时返回 null', () => {
    expect(buildTabPayload({ url: 'chrome://newtab' })).toBeNull()
    expect(buildTabPayload({ title: '无 activeTab 授权' })).toBeNull()
    expect(buildTabPayload(null)).toBeNull()
  })

  it('元数据优先于标签属性，划词优先于视频字幕', () => {
    const tab = { url: 'https://a.com/v', title: '标签标题', favIconUrl: 'https://a.com/f.ico' }
    expect(buildTabPayload(tab, { title: 'OG 标题', selection: '划的字', currentSubtitle: '字幕', videoTime: '01:02' })).toEqual({
      url: 'https://a.com/v', title: 'OG 标题', description: '', selection: '划的字', icon: 'https://a.com/f.ico',
    })
    expect(buildTabPayload(tab, { currentSubtitle: '字幕', videoTime: '01:02' })!.selection).toBe('【01:02】字幕')
  })

  it('图标只认 http(s)', () => {
    const p = buildTabPayload({ url: 'https://a.com', favIconUrl: 'data:image/png;base64,xx' }, { icon: 'javascript:1' })
    expect(p!.icon).toBe('')
  })

  it('产出的消息能被主站协议解析（两端契约）', () => {
    const payload = buildTabPayload({ url: 'https://a.com/x', title: 'A' }, { selection: '重点' })
    const parsed = parseInboundMessage(toAppMessage('tab', { tab: payload }))
    expect(parsed).toEqual({
      type: 'tab',
      tab: { url: 'https://a.com/x', title: 'A', description: '', selection: '重点', icon: '' },
    })
    expect(parseInboundMessage(toAppMessage('save'))).toEqual({ type: 'save' })
  })
})

describe('parseAppMessage', () => {
  const ok = { ns: 'ulink-ext', v: 1 }
  it('只认当前主站 origin 发来的本协议消息', () => {
    expect(parseAppMessage(APP_ORIGIN, { ...ok, type: 'ready' }, APP_ORIGIN)).toEqual({ type: 'ready' })
    expect(parseAppMessage(APP_ORIGIN, { ...ok, type: 'matched', url: 'https://a.com/', saved: true }, APP_ORIGIN))
      .toEqual({ type: 'matched', url: 'https://a.com/', saved: true })
    expect(parseAppMessage('https://evil.example', { ...ok, type: 'ready' }, APP_ORIGIN)).toBeNull()
    expect(parseAppMessage(APP_ORIGIN, { type: 'ready' }, APP_ORIGIN)).toBeNull()
    expect(parseAppMessage(APP_ORIGIN, { ...ok, v: 2, type: 'ready' }, APP_ORIGIN)).toBeNull()
    expect(parseAppMessage(APP_ORIGIN, { ...ok, type: 'matched' }, APP_ORIGIN)).toBeNull()
  })

  it('saved 只认严格的 true', () => {
    expect(parseAppMessage(APP_ORIGIN, { ...ok, type: 'matched', url: 'https://a.com/', saved: 'yes' }, APP_ORIGIN))
      .toEqual({ type: 'matched', url: 'https://a.com/', saved: false })
  })
})

describe('sameUrl', () => {
  it('按 URL 规整后比较', () => {
    expect(sameUrl('https://a.com', 'https://a.com/')).toBe(true)
    expect(sameUrl('https://a.com/x', 'https://a.com/y')).toBe(false)
    expect(sameUrl('not a url', 'https://a.com/')).toBe(false)
  })
})

describe('2.1 在网页上保存密码：与主站协议互通', () => {
  it('扩展发出的 caps / consent / credential，主站都能解析成同样的内容', () => {
    expect(parseInboundMessage(toAppMessage('caps', { caps: buildCaps(true, '2.1.0') })))
      .toEqual({ type: 'caps', caps: { siteCredentials: true, granted: true, version: '2.1.0', browserBookmarks: true, webAssist: true, webAssistOn: false, webAssistHidden: 0 } })
    expect(parseInboundMessage(toAppMessage('consent', { granted: false, version: '2.1.0', source: 'browser' })))
      .toEqual({ type: 'consent', granted: false, version: '2.1.0', source: 'browser' })
    const credential = { url: 'https://github.com/login', username: 'me', password: 'pw' }
    expect(parseInboundMessage(toAppMessage('credential', { credential }))).toEqual({ type: 'credential', credential })
  })

  it('主站发出的 consent-request / consent-revoke，扩展能识别；其他 origin 一律不认', () => {
    expect(parseAppMessage(APP_ORIGIN, buildOutboundMessage({ type: 'consent-request' }), APP_ORIGIN)).toEqual({ type: 'consent-request' })
    expect(parseAppMessage(APP_ORIGIN, buildOutboundMessage({ type: 'consent-revoke' }), APP_ORIGIN)).toEqual({ type: 'consent-revoke' })
    expect(parseAppMessage('https://evil.example', buildOutboundMessage({ type: 'consent-request' }), APP_ORIGIN)).toBeNull()
  })

  it('buildCaps：granted 只认 true，版本号非字符串为空', () => {
    expect(buildCaps('yes', 2)).toEqual({ siteCredentials: true, granted: false, version: '', browserBookmarks: true, webAssist: true, webAssistOn: false, webAssistHidden: 0 })
    expect(buildCaps(true, '2.1.1', { on: true, hidden: 3.7 })).toMatchObject({ webAssistOn: true, webAssistHidden: 3 })
  })

  it('hostOf：小写、去 www.，非 http(s) 为空', () => {
    expect(hostOf('https://WWW.GitHub.com/login')).toBe('github.com')
    expect(hostOf('chrome://settings')).toBe('')
    expect(hostOf('nonsense')).toBe('')
  })

  it('sameSiteHost：登录后跳到同站子域仍算同一网站，兄弟子域与相似域名不算', () => {
    expect(sameSiteHost('accounts.example.com', 'example.com')).toBe(true)
    expect(sameSiteHost('example.com', 'example.com')).toBe(true)
    expect(sameSiteHost('a.github.io', 'b.github.io')).toBe(false)
    expect(sameSiteHost('notexample.com', 'example.com')).toBe(false)
    expect(sameSiteHost('', 'example.com')).toBe(false)
  })

  it('sanitizeCapturedLogin：用户名去首尾空白，密码原样；缺一项或超长不收', () => {
    expect(sanitizeCapturedLogin({ username: ' me ', password: ' pw ', url: 'https://evil/' })).toEqual({ username: 'me', password: ' pw ' })
    expect(sanitizeCapturedLogin({ username: '', password: 'pw' })).toBeNull()
    expect(sanitizeCapturedLogin({ username: 'me', password: '' })).toBeNull()
    expect(sanitizeCapturedLogin({ username: 'me', password: 'x'.repeat(1025) })).toBeNull()
    expect(sanitizeCapturedLogin(null)).toBeNull()
  })
})
