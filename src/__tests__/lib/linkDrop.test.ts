/**
 * linkDrop — 拖入链接的识别与解析
 */
import { describe, it, expect } from 'vitest'
import { isLinkDrag, readDroppedLink } from '../../lib/linkDrop'
import { PAYLOAD_KEY } from '../../config/constants'

const dt = (data: Record<string, string>) => ({
  types: Object.keys(data),
  getData: (t: string) => data[t] ?? '',
})

describe('isLinkDrag', () => {
  it('网页链接拖动是', () => {
    expect(isLinkDrag(dt({ 'text/uri-list': 'https://a.com/', 'text/plain': 'https://a.com/' }))).toBe(true)
  })
  it('文件、站内卡片、纯文字都不是', () => {
    expect(isLinkDrag(dt({ Files: '', 'text/uri-list': 'file:///x' }))).toBe(false)
    expect(isLinkDrag(dt({ [PAYLOAD_KEY]: '{}', 'text/uri-list': 'https://a.com/' }))).toBe(false)
    expect(isLinkDrag(dt({ 'text/plain': 'hello' }))).toBe(false)
    expect(isLinkDrag(null)).toBe(false)
  })
})

describe('readDroppedLink', () => {
  it('取 uri-list 第一条网址，标题取链接文字', () => {
    const link = readDroppedLink(dt({
      'text/uri-list': '# 注释\r\nhttps://vuejs.org/guide/\r\nhttps://other.com/',
      'text/html': '<a href="https://vuejs.org/guide/">  Vue  指南 </a>',
    }))
    expect(link).toEqual({ url: 'https://vuejs.org/guide/', title: 'Vue 指南' })
  })

  it('没有 uri-list 时接受 text/plain 里的单个网址；没有 html 时标题为空', () => {
    expect(readDroppedLink(dt({ 'text/plain': ' https://a.com/x ' }))).toEqual({ url: 'https://a.com/x', title: '' })
  })

  it('text/plain 是一段文字（含网址）不算链接', () => {
    expect(readDroppedLink(dt({ 'text/plain': '看这个 https://a.com/' }))).toBeNull()
  })

  it('只接受 http(s)：javascript: / file: / chrome: 一律丢弃', () => {
    expect(readDroppedLink(dt({ 'text/uri-list': 'javascript:alert(1)' }))).toBeNull()
    expect(readDroppedLink(dt({ 'text/uri-list': 'file:///C:/x.html' }))).toBeNull()
    expect(readDroppedLink(dt({ 'text/uri-list': 'chrome://settings' }))).toBeNull()
  })

  it('html 里没有指向该网址的链接时退回第一个链接的文字，再没有则用 title 属性', () => {
    expect(readDroppedLink(dt({ 'text/uri-list': 'https://a.com/', 'text/html': '<a href="https://b.com/">B 站</a>' }))?.title).toBe('B 站')
    expect(readDroppedLink(dt({ 'text/uri-list': 'https://a.com/', 'text/html': '<a href="https://a.com/" title="提示"><img src="x.png"></a>' }))?.title).toBe('提示')
  })

  it('空值返回 null', () => {
    expect(readDroppedLink(null)).toBeNull()
    expect(readDroppedLink(dt({}))).toBeNull()
  })
})
