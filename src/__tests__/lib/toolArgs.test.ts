/**
 * toolArgs.test.ts — 模型工具参数里的标记残留在执行前清掉，正常内容不动。
 */
import { describe, it, expect } from 'vitest'
import { cleanToolArgs } from '../../lib/ai/toolArgs.js'

describe('cleanToolArgs', () => {
  it.each([
    ['Coolors</url>', 'Coolors'],
    ['Coolors</title>\n</parameter>', 'Coolors'],
    ['<title>Coolors</title>', 'Coolors'],
    ['<parameter=title>Coolors</parameter>', 'Coolors'],
    ['Coolors</title><url>https://coolors.co', 'Coolors'],
    ['https://coolors.co</url>', 'https://coolors.co'],
    ['配色工具</notes>\n<tags>["设计"]', '配色工具'],
  ])('清掉残留：%s', (dirty, clean) => {
    expect(cleanToolArgs(dirty)).toBe(clean)
  })

  it.each([
    'Rust 的 Vec<T> 详解',
    'HTML <div> 布局教程',
    '怎么写 <title></title>',
    'a < b 与 c > d',
    '<p>配色<strong>工具</strong></p>',
  ])('正常内容不动：%s', (text) => {
    expect(cleanToolArgs(text)).toBe(text)
  })

  it('嵌套数组与对象里的字符串也清理，其他类型原样', () => {
    expect(cleanToolArgs({ action: 'add', tags: ['设计</tags>'], items: [{ title: 'A</title>', n: 1 }], confirm: true, x: null }))
      .toEqual({ action: 'add', tags: ['设计'], items: [{ title: 'A', n: 1 }], confirm: true, x: null })
  })
})
