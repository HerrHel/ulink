/**
 * PurgeCSS 误杀审计（build/cssAudit.ts）单测：动态前缀提取、元凶 class 归因、白名单/字面量豁免。
 */
import { describe, expect, it } from 'vitest'
import {
  classNamesOfSelector,
  extractDynamicClassPrefixes,
  findSuspectedFalsePurges,
  isSafelistedClass,
  literalIndex,
} from '../../../build/cssAudit'

describe('extractDynamicClassPrefixes', () => {
  it('识别模板字面量与字符串拼接', () => {
    const p = extractDynamicClassPrefixes(
      "const a = `card-${x}`; const b = :class=\"'status-' + tx.status\"; const c = 'is-' + y",
    )
    expect(p.has('card-')).toBe(true)
    expect(p.has('status-')).toBe(true)
    expect(p.has('is-')).toBe(true)
  })

  it('识别 Vue Transition / TransitionGroup 的 name', () => {
    const p = extractDynamicClassPrefixes('<Transition name="up-popover"><div/></Transition><TransitionGroup tag="ul" name="list">')
    expect(p.has('up-popover-')).toBe(true)
    expect(p.has('list-')).toBe(true)
  })

  it('忽略过短前缀与非 class 形态的插值（URL 路径）', () => {
    const p = extractDynamicClassPrefixes('`a-${x}` `/api/items/${id}` `https://x.com/${y}`')
    expect(p.size).toBe(0)
  })
})

describe('classNamesOfSelector', () => {
  it('取出复合选择器中的全部 class', () => {
    expect(classNamesOfSelector('.sp-tx-badge.status-paid .sp-tx-badge-dot:hover')).toEqual([
      'sp-tx-badge', 'status-paid', 'sp-tx-badge-dot',
    ])
    expect(classNamesOfSelector('[data-x] img')).toEqual([])
  })
})

describe('findSuspectedFalsePurges', () => {
  const prefixes = ['status-', 'up-popover-', 'user-']

  it('元凶 class 命中动态前缀 → 疑似误杀', () => {
    const r = findSuspectedFalsePurges(['.sp-tx-badge.status-paid'], prefixes, {
      isLiteral: (c) => c === 'sp-tx-badge',
    })
    expect(r).toEqual([{ selector: '.sp-tx-badge.status-paid', className: 'status-paid', prefix: 'status-' }])
  })

  it('源码里字面出现的 class 是无辜的，不拿它归因', () => {
    // user-popover-card 字面存在；真正导致删除的是 Transition 生成的 up-popover-leave-to
    const r = findSuspectedFalsePurges(['.up-popover-leave-to .user-popover-card'], prefixes, {
      isLiteral: (c) => c === 'user-popover-card',
    })
    expect(r).toHaveLength(1)
    expect(r[0].className).toBe('up-popover-leave-to')
  })

  it('白名单覆盖或在 ignore 中的 class 不报', () => {
    expect(findSuspectedFalsePurges(['.status-paid'], prefixes, { safelist: [/^status-/] })).toEqual([])
    expect(findSuspectedFalsePurges(['.status-paid'], prefixes, { ignore: new Set(['status-paid']) })).toEqual([])
  })

  it('不命中任何动态前缀 → 视为普通死代码，不报', () => {
    expect(findSuspectedFalsePurges(['.legacy-unused'], prefixes)).toEqual([])
  })

  it('选择器只因属性被删（无元凶 class）→ 不报', () => {
    expect(findSuspectedFalsePurges(['.group-tiptap [data-resize-container]'], prefixes, {
      safelist: [/^group-/],
    })).toEqual([])
  })
})

describe('辅助判定', () => {
  it('isSafelistedClass 兼容字符串与正则', () => {
    expect(isSafelistedClass('open', ['open'])).toBe(true)
    expect(isSafelistedClass('card-x', [/^card-/])).toBe(true)
    expect(isSafelistedClass('opened', ['open'])).toBe(false)
  })

  it('literalIndex 按 [\\w-] 整词匹配（不做子串匹配）', () => {
    const has = literalIndex('<div class="status-paid foo">')
    expect(has('status-paid')).toBe(true)
    expect(has('status')).toBe(false)
  })
})
