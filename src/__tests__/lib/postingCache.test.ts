import { expect, it } from 'vitest'
import { pack, unpack } from '../../lib/searchCore/postingCache.js'

it('数字倒排缓存保持大键、差量和边界槽位', () => {
  const lists = new Map([[0, [0, 127, 255, 65536]], [2 ** 32 + 7, [109999]]])
  expect(unpack(pack(lists), 110000)).toEqual(lists)
  expect(() => unpack(pack(lists), 109999)).toThrow()
})
it('截断、重复键、零增量和尾部垃圾触发重建', () => {
  for (const bytes of [[128], [2,1,1,1,1,1,2], [1,1,1,0], [0,0]])
    expect(() => unpack(Uint8Array.from(bytes), 10)).toThrow()
})
