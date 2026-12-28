import { expect, test } from '@playwright/test'
import { readdirSync } from 'node:fs'
import type { WorkerRequest, WorkerResponse } from '../src/lib/searchCore/types'
import { isProd } from './helpers/cloudbaseDevice'

test('生产搜索 Worker 首次检索、延迟切片、换库', async ({ page }) => {
  test.skip(!isProd, '直接验证生产构建的 Worker')
  test.setTimeout(150000)
  const size = Number(process.env.LV_BENCH_N || 10000)
  expect(Number.isSafeInteger(size) && size > 0 && size <= 100000).toBe(true)
  const files = readdirSync('dist/assets').filter(f => /^search\.worker-.*\.js$/.test(f))
  expect(files).toHaveLength(1)
  await page.goto('/version.json')
  const result = await page.evaluate(async ({ size, file }) => {
    let worker = new Worker('/assets/' + file, { type: 'module' })
    function send<T extends WorkerResponse['type']>(request: WorkerRequest, type: T) {
      return new Promise<Extract<WorkerResponse, { type: T }>>((resolve, reject) => {
        worker.onerror = e => reject(Error(e.message))
        worker.onmessage = ({ data }) => {
          if (data.type === 'error') reject(Error(data.message))
          if (data.type === type) resolve(data)
        }
        worker.postMessage(request)
      })
    }
    const common = { attrNames: [], categoryId: '', categoryName: '', useCount: 0 }
    const bookmarks = Array.from({ length: size }, (_, i) => ({
      ...common, id: String(i), title: i ? '前端开发资料 ' + i : '重庆 uniqueneedle',
      url: 'https://example.com/' + i, notes: '测试资料和笔记 ' + i, username: '', parentId: '',
    }))
    const groups = Array.from({ length: Math.floor(size / 10) }, (_, i) => ({
      ...common, id: 'g' + i, name: '开发笔记 ' + i, bookmarkIds: [String(i)], notes: '一条笔记',
    }))
    const t = performance.now()
    try {
      const built = await send({ type: 'patch', epoch: 1, cacheOwner: 'test', patch: { reset: true, bookmarks, groups } }, 'patched')
      const hits = await send({ type: 'search', epoch: 1, reqId: 1, query: 'chongqing', opts: { kinds: 'bm' } }, 'search')
      const firstMs = performance.now() - t
      const cold = await send({ type: 'stats', reqId: 2 }, 'stats')
      let warmMs = 0
      let restored = false
      if (size >= 10000) {
        for (let i = 0; i < 160; i++) {
          if ((await send({ type: 'stats', reqId: 8 }, 'stats')).stats.saved) break
          await new Promise(resolve => setTimeout(resolve, 50))
        }
        worker.terminate()
        const start = performance.now()
        worker = new Worker('/assets/' + file, { type: 'module' })
        const warm = await send({ type: 'patch', epoch: 1, cacheOwner: 'test', patch: { reset: true, bookmarks, groups } }, 'patched')
        restored = !!warm.restored
        const found = await send({ type: 'search', epoch: 1, reqId: 9, query: 'chongqing', opts: { kinds: 'bm' } }, 'search')
        if (found.hits.length !== 1 || found.hits[0].id !== '0') throw Error('invalid warm results')
        warmMs = performance.now() - start
      }
      const rag = await send({ type: 'rag', epoch: 1, reqId: 3, query: 'uniqueneedle', maxChunks: 1, neighbors: [] }, 'rag')
      if (size >= 10000) {
        const patch = { reset: true, bookmarks, groups }
        const other = await send({ type: 'patch', epoch: 2, cacheOwner: 'other', patch }, 'patched')
        if (other.restored) throw Error('cross-owner cache hit')
        bookmarks[0].title = 'changed'
        const changed = await send({ type: 'patch', epoch: 3, cacheOwner: 'other', patch }, 'patched')
        if (changed.restored) throw Error('stale cache hit')
      }
      await send({ type: 'patch', epoch: 4, patch: { reset: true } }, 'patched')
      const empty = await send({ type: 'rag', epoch: 4, reqId: 4, query: 'uniqueneedle', maxChunks: 1, neighbors: [] }, 'rag')
      return { docs: built.docs, firstMs, warmMs, restored, buildMs: built.ms, firstRagMs: rag.ms,
        hits: hits.hits.map(h => h.id), coldChunks: cold.stats.ragChunks,
        sources: rag.chunks.map(c => c.sourceId), remaining: empty.chunks.length }
    } finally { worker.terminate() }
  }, { size, file: files[0] })
  console.log(result)
  if (size >= 10000) expect(result.restored).toBe(true)
  expect(result).toMatchObject({ docs: size + Math.floor(size / 10), hits: ['0'], coldChunks: 0, sources: ['0'], remaining: 0 })
})
