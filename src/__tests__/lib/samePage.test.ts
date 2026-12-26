/**
 * samePageKey —— 「同一页」比对键，各新增入口共用（2026-12-25 由 bookmarkUrlKey / isExactDuplicate 等合并而来）
 * 只抹掉不改变指向的写法差异；路径、端口、有含义的参数、#/ 路由不同必须仍是不同键。
 */
import { describe, it, expect } from 'vitest'
import { samePageKey } from '../../lib/samePage.js'

describe('samePageKey', () => {
  it.each([
    ['https://vert.sh', 'https://vert.sh/'],
    ['http://vert.sh', 'https://vert.sh'],
    ['https://www.ilovepdf.com', 'https://ilovepdf.com/'],
    ['https://Tools.PDF24.org/', 'https://tools.pdf24.org'],
    ['https://cloudconvert.com/#top', 'https://cloudconvert.com/'],
    ['  https://vert.sh  ', 'https://vert.sh'],
    ['https://example.com/docs/', 'https://example.com/docs'],
    ['https://example.com:443/a', 'https://example.com/a'],
    ['vert.sh/a', 'https://vert.sh/a'],
    ['https://example.com/a?utm_source=wx&spm=1&fbclid=2', 'https://example.com/a'],
    ['https://example.com/a?id=1&utm_medium=x', 'https://example.com/a?id=1'],
    ['https://example.com/a#:~:text=hello', 'https://example.com/a'],
  ])('%s ≡ %s', (a, b) => {
    expect(samePageKey(a)).toBe(samePageKey(b))
    expect(samePageKey(a)).not.toBe('')
  })

  it.each([
    ['https://example.com/a', 'https://example.com/b'],
    ['https://example.com/?q=1', 'https://example.com/?q=2'],
    ['https://a.example.com', 'https://b.example.com'],
    ['https://example.com:8080/', 'https://example.com/'],
    ['https://youtu.be/AbC', 'https://youtu.be/aBc'],
    ['https://example.com/?from=en', 'https://example.com/?from=ja'],
    ['https://example.com/?ref=a', 'https://example.com/'],
    ['https://example.com/#/a', 'https://example.com/#/b'],
    ['https://example.com/#!a', 'https://example.com/'],
    ['https://mail.example.com/#inbox/1', 'https://mail.example.com/#inbox/2'],
  ])('%s ≠ %s', (a, b) => {
    expect(samePageKey(a)).not.toBe(samePageKey(b))
  })

  it('空值返回空串（调用方视为无法比对）', () => {
    expect(samePageKey('')).toBe('')
    expect(samePageKey('   ')).toBe('')
    expect(samePageKey(null)).toBe('')
    expect(samePageKey(undefined)).toBe('')
  })

  it('非 http(s) 协议原样比较', () => {
    expect(samePageKey('mailto:a@b.com')).toBe('mailto:a@b.com')
    expect(samePageKey('mailto:a@b.com')).not.toBe(samePageKey('mailto:c@d.com'))
  })

  it('密文无法比对；解析不了的按原文比', () => {
    const cipher = [32, 12, 32].map(n => btoa(String.fromCharCode(...Array.from({ length: n }, (_, i) => i * 7 + n)))).join('.')
    expect(samePageKey(cipher)).toBe('')
    expect(samePageKey('http://')).toBe('http://')
  })
})
