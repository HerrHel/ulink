/**
 * intakeChoices.test.ts — 智能预填分类 / 标签改「编号清单」（functions/api/extract-metadata.ts，2026-11-29）
 */
import { describe, it, expect } from 'vitest'
import { buildIntakeChoiceClauses, resolveIntakeChoices, buildIntakePrompt } from '../../../functions/api/extract-metadata.js'

const cats = [
  { id: 'cmh8x2abc1', name: '开发工具' },
  { id: 'cmh8x2abc2', name: '设计资源' },
  { id: 'cmh8x2abc3', name: '恶意`分类\n换行' },
]
const attrs = [
  { id: 'amh8x2q1', name: '开源' },
  { id: 'amh8x2q2', name: '免费' },
]

describe('buildIntakeChoiceClauses', () => {
  it('输出「编号.名称」清单，不含任何 ID；名称经消毒', () => {
    const r = buildIntakeChoiceClauses(cats, attrs)
    expect(r.catClause).toContain('1.开发工具')
    expect(r.catClause).toContain('2.设计资源')
    expect(r.attrClause).toContain('2.免费')
    for (const c of cats) expect(r.catClause).not.toContain(c.id)
    expect(r.catClause).not.toContain('`')
    expect(r.catClause.split('\n').length).toBe(2) // 名称里的换行不会切出新行
    expect(r.catIds).toEqual(cats.map((c) => c.id))
  })

  it('比旧的 {id,name} JSON 清单短', () => {
    const r = buildIntakeChoiceClauses(cats, attrs)
    const old = JSON.stringify(cats) + JSON.stringify(attrs)
    expect(r.catClause.length + r.attrClause.length).toBeLessThan(old.length)
  })

  it('空列表不出子句；提示词约定输出编号字段', () => {
    expect(buildIntakeChoiceClauses([], []).catClause).toBe('')
    const p = buildIntakePrompt({ url: 'https://a.com', ...buildIntakeChoiceClauses(cats, attrs) })
    expect(p).toContain('"category"')
    expect(p).toContain('"attrs"')
  })
})

describe('resolveIntakeChoices', () => {
  const { catIds, attrIds } = buildIntakeChoiceClauses(cats, attrs)
  it('编号（数字或数字字符串）映射回 ID；0 / 越界 / 非法丢弃', () => {
    expect(resolveIntakeChoices({ category: 2, attrs: [1, '2'] }, catIds, attrIds)).toEqual({ categoryId: 'cmh8x2abc2', attrIds: ['amh8x2q1', 'amh8x2q2'] })
    expect(resolveIntakeChoices({ category: 0, attrs: [9, -1, 'x'] }, catIds, attrIds)).toEqual({ categoryId: undefined, attrIds: [] })
    expect(resolveIntakeChoices({ category: 1.5 }, catIds, attrIds).categoryId).toBeUndefined()
  })
  it('兼容旧口径（模型直接回 ID）；ID 不在清单里丢弃', () => {
    expect(resolveIntakeChoices({ suggestedCategoryId: 'cmh8x2abc1', suggestedAttrIds: ['amh8x2q2', 'nope'] }, catIds, attrIds))
      .toEqual({ categoryId: 'cmh8x2abc1', attrIds: ['amh8x2q2'] })
    expect(resolveIntakeChoices({ suggestedCategoryId: 'null' }, catIds, attrIds).categoryId).toBeUndefined()
  })
  it('标签最多 3 个且去重；空对象安全', () => {
    expect(resolveIntakeChoices({ attrs: [1, 1, 2, 1] }, catIds, attrIds).attrIds).toEqual(['amh8x2q1', 'amh8x2q2'])
    expect(resolveIntakeChoices(null, catIds, attrIds)).toEqual({ categoryId: undefined, attrIds: [] })
  })
})
