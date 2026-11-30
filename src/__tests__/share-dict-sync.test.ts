import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * 分享页 SSR 文案字典（functions/_lib/share-render.ts 的 T，派生到 share-ssr 云函数）护栏。
 *
 * 历史（P2-7）：曾有第二份渲染实现 supabase/functions/share-html/index.ts（Supabase Edge Function
 * 旧保底），本文件原用于锁两份 T 字典 key/文案不漂移。2026-11-30（Supabase 退役 P5，
 * docs/SUPABASE_RETIREMENT.md）归档目录删除后只剩一份真源，同步断言随之删除，改为锁真源自身：
 *   1. 含 zh-CN / en-US 两个语言分支
 *   2. 分类分享相关 key 双语齐全（防误删）
 *   3. zh-CN 与 en-US 的 key 集合一致（防只加一种语言，另一语言页渲染出 key 名）。
 *      例外：英文单数变体 `*_one`（pick() 在 n===1 时取它，否则回退基础键；中文无单复数，
 *      不需要），但每个 `*_one` 的基础键必须双语都有。
 */

const ROOT = resolve(import.meta.dirname, '../..')

const SHARE_RENDER = resolve(ROOT, 'functions/_lib/share-render.ts')

/** 提取 `const NAME = {` 到括号配平的 `}`（含）之间的源码 */
function extractConst(src: string, name: string): string {
  const m = new RegExp(`\\bconst\\s+${name}\\s*=\\s*(\\{)`).exec(src)
  if (!m) throw new Error(`const ${name} 未找到`)
  const start = m.index + m[0].indexOf('{')
  let depth = 0
  let inStr: "'" | '"' | null = null
  let esc = false
  let i = start
  for (; i < src.length; i++) {
    const c = src[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === inStr) inStr = null
    } else if (c === "'" || c === '"') {
      inStr = c
    } else if (c === '{') {
      depth++
    } else if (c === '}') {
      depth--
      if (depth === 0) return src.slice(start, i + 1)
    }
  }
  throw new Error(`const ${name} 括号未配平`)
}

/**
 * 递归收集 TS 对象字面量的扁平 key 路径集合（跳过注释与字符串内容）。
 * 仅支持纯字面量（key: string | { … }），不支持函数/模板串——T 字典满足该前提，
 * 若未来 T 引入函数值需先升级本解析器。
 */
function collectKeyValues(body: string): Map<string, string> {
  const values = new Map<string, string>()
  const n = body.length

  function skipTrivia(i: number): number {
    // 空白 / 注释 / 字符串整体
    while (i < n) {
      const c = body[i]
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') { i++; continue }
      if (c === '/' && body[i + 1] === '/') { while (i < n && body[i] !== '\n') i++; continue }
      if (c === '/' && body[i + 1] === '*') {
        i += 2
        while (i < n && !(body[i] === '*' && body[i + 1] === '/')) i++
        i += 2
        continue
      }
      break
    }
    return i
  }

  function readString(i: number): [value: string, next: number] {
    const quote = body[i]
    let j = i + 1
    let out = ''
    while (j < n) {
      const c = body[j]
      if (c === '\\') { out += body[j + 1] ?? ''; j += 2; continue }
      if (c === quote) return [out, j + 1]
      out += c
      j++
    }
    throw new Error('字符串未闭合')
  }

  function parseObject(i: number, prefix: string): number {
    // body[i] === '{'
    i = skipTrivia(i + 1)
    while (i < n) {
      i = skipTrivia(i)
      if (i >= n) throw new Error('对象未闭合')
      if (body[i] === '}') return i + 1

      // key
      let key: string
      if (body[i] === "'" || body[i] === '"') {
        ;[key, i] = readString(i)
      } else {
        const m = /^[A-Za-z_$][\w$]*/.exec(body.slice(i))
        if (!m) throw new Error(`无法解析 key：${body.slice(i, i + 20)}`)
        key = m[0]
        i += m[0].length
      }
      i = skipTrivia(i)
      if (body[i] !== ':') throw new Error(`key ${key} 后缺冒号`)

      const path = prefix ? `${prefix}.${key}` : key
      i = skipTrivia(i + 1)
      if (body[i] === '{') {
        i = parseObject(i, path)
      } else if (body[i] === "'" || body[i] === '"') {
        // 字符串叶子：记录 key → value（readString 已解转义）
        const [v, ni] = readString(i)
        values.set(path, v)
        i = ni
      } else {
        // 裸标量（不应出现于纯文案字典）：跳至分隔符，值记空串
        while (i < n && body[i] !== ',' && body[i] !== '}') i++
        values.set(path, '')
      }
      i = skipTrivia(i)
      if (i < n && body[i] === ',') i++
    }
    throw new Error('对象未闭合')
  }

  parseObject(0, '')
  return values
}

/** 提取字典并按语言分支返回扁平 key → 文案 映射（去掉 zh-CN./en-US. 前缀） */
function dictOf(src: string): Record<'zh' | 'en', Map<string, string>> {
  const body = extractConst(src, 'T')
  const all = collectKeyValues(body)
  const zh = new Map<string, string>()
  const en = new Map<string, string>()
  for (const [p, v] of all) {
    if (p.startsWith('zh-CN.')) zh.set(p.slice('zh-CN.'.length), v)
    else if (p.startsWith('en-US.')) en.set(p.slice('en-US.'.length), v)
  }
  return { zh, en }
}

describe('分享页 SSR 文案字典（share-render 真源）', () => {
  const renderSrc = readFileSync(SHARE_RENDER, 'utf8')

  it('真源存在且含 zh-CN / en-US 两个语言分支', () => {
    expect(renderSrc.length).toBeGreaterThan(1000)
    const body = extractConst(renderSrc, 'T')
    expect(body).toContain('zh-CN')
    expect(body).toContain('en-US')
  })

  it('分类分享 key 双语齐全（防误删）', () => {
    const render = dictOf(renderSrc)
    for (const k of ['defaultCategoryName', 'emptyCategory', 'catDesc', 'catBookmarks', 'categoryMeta']) {
      expect(render.zh.has(k), `zh.${k}`).toBe(true)
      expect(render.en.has(k), `en.${k}`).toBe(true)
    }
  })

  it('zh-CN 与 en-US 的 key 集合一致（英文 *_one 单数变体除外）', () => {
    const render = dictOf(renderSrc)
    const isPluralOne = (k: string) => k.endsWith('_one')
    const onlyZh = [...render.zh.keys()].filter(k => !render.en.has(k))
    const onlyEn = [...render.en.keys()].filter(k => !render.zh.has(k) && !isPluralOne(k))
    expect({ onlyZh, onlyEn }).toEqual({ onlyZh: [], onlyEn: [] })
    expect(render.zh.size).toBeGreaterThan(10)
  })

  it('每个英文 *_one 单数变体都有双语基础键（pick() 回退目标存在）', () => {
    const render = dictOf(renderSrc)
    const ones = [...render.en.keys()].filter(k => k.endsWith('_one'))
    expect(ones.length).toBeGreaterThan(0)
    const orphan = ones.map(k => k.slice(0, -'_one'.length)).filter(b => !render.en.has(b) || !render.zh.has(b))
    expect(orphan).toEqual([])
  })
})
