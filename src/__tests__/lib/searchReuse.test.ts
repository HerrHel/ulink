import { expect, it, vi } from 'vitest'
import { fuseSearch } from '../../lib/searchFuse.js'
import { largeScaleSearch } from '../../lib/searchClient.js'

it('建议和过滤共用命中，截断、正文补充、返回数组及新索引互不影响', () => {
  const search = vi.fn(() => [{ item: { id: 'a' } }, { item: { id: 'b' } }])
  const index = { search }
  expect(fuseSearch(index, 'cat', 1)).toHaveLength(1)
  expect(fuseSearch(index, 'cat', undefined, () => [{ id: 'c' }])).toHaveLength(3)
  fuseSearch(index, 'cat').pop()
  expect(fuseSearch(index, 'cat')).toHaveLength(2)
  expect(search).toHaveBeenCalledTimes(1)
  fuseSearch({ search }, 'cat')
  expect(search).toHaveBeenCalledTimes(2)
})

it('多词交集不会污染原始命中，超出容量的查询会重新计算', () => {
  const search = vi.fn((q: string) => q.includes(' ') ? [] : [{ item: { id: 'a' } }])
  const index = { search }
  for (let i = 0; i < 2; i++) expect(fuseSearch(index, 'a b')).toHaveLength(1)
  expect(search).toHaveBeenCalledTimes(3)
  for (let i = 0; i < 6; i++) fuseSearch(index, String(i))
  fuseSearch(index, 'a')
  expect(search).toHaveBeenCalledTimes(10)
  const big = { search: vi.fn(() => Array.from({ length: 257 }, () => ({ item: { id: 'b' } }))) }
  for (let i = 0; i < 2; i++) fuseSearch(big, 'b')
  expect(big.search).toHaveBeenCalledTimes(2)
})

it('大库整表命中仅保留近期并行查询，重置会清空', () => {
  const engine = largeScaleSearch as unknown as {
    remember(k: string, o: string, hits: unknown[]): void
    cache: Map<string, unknown[]>
    lastGood: Map<string, unknown[]>
  }
  largeScaleSearch._resetForTest()
  try {
    for (let i = 0; i < 10; i++) engine.remember(String(i), String(i), Array(5000))
    for (const m of [engine.cache, engine.lastGood]) expect([...m.keys()]).toEqual(['6','7','8','9'])
  } finally {
    largeScaleSearch._resetForTest()
  }
  expect(engine.cache.size + engine.lastGood.size).toBe(0)
})
