import { expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { pinyin } from 'pinyin-pro'
import { HybridSearchIndex } from '../../lib/searchCore/hybridIndex.js'
import { pack, POSTINGS_VERSION, unpack } from '../../lib/searchCore/postingCache.js'
import type { PinyinArrayFn } from '../../lib/searchCore/text.js'

it('数字倒排缓存保持大键、差量和边界槽位', () => {
  const lists = new Map([[0, [0, 127, 255, 65536]], [2 ** 32 + 7, [109999]]])
  expect(unpack(pack(lists), 110000)).toEqual(lists)
  expect(() => unpack(pack(lists), 109999)).toThrow()
})
it('截断、重复键、零增量和尾部垃圾触发重建', () => {
  for (const bytes of [[128], [2,1,1,1,1,1,2], [1,1,1,0], [0,0]])
    expect(() => unpack(Uint8Array.from(bytes), 10)).toThrow()
})

it('索引算法变了必须给 POSTINGS_VERSION 加一（旧缓存会静默漏搜），再更新这里的指纹', () => {
  const index = new HybridSearchIndex(pinyin as unknown as PinyinArrayFn)
  index.applyPatch({
    reset: true,
    bookmarks: [
      { id: 'a', title: '重庆银行 Online', url: 'https://www.example.com/路径?q=1', notes: '长长的备注 café', username: 'user_01', attrNames: ['工具'], categoryId: 'c', categoryName: '金融', parentId: '', useCount: 1 },
      { id: 'b', title: 'GitHub 仓库', url: 'https://github.com/vuejs/core', notes: '', username: '', attrNames: [], categoryId: '', categoryName: '', parentId: '', useCount: 0 },
    ],
    groups: [{ id: 'g', name: '行长笔记', notes: '正文', attrNames: [], categoryId: '', categoryName: '', bookmarkIds: ['a'], useCount: 0 }],
  })
  const lists = [...index.postingLists].sort((x, y) => x[0] - y[0])
  const fingerprint = createHash('sha256').update(JSON.stringify(lists)).digest('hex').slice(0, 16)
  expect({ version: POSTINGS_VERSION, fingerprint }).toEqual({ version: 1, fingerprint: '8ef85609b7b02116' })
})
