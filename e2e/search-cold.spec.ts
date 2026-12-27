import { expect, test } from '@playwright/test'
import { readdirSync } from 'node:fs'
import type { WorkerRequest, WorkerResponse } from '../src/lib/searchCore/types'
import { isProd } from './helpers/cloudbaseDevice'

test('生产搜索 Worker 首次检索、延迟切片、换库', async ({ page }) => {
  test.skip(!isProd, '直接验证生产构建的 Worker')
  test.setTimeout(150000)
  const size = Number(process.env.LV_BENCH_N || 5000)
  expect(Number.isSafeInteger(size) && size > 0 && size <= 100000).toBe(true)
  const files = readdirSync('dist/assets').filter(f => /^search\.worker-.*\.js$/.test(f))
  expect(files).toHaveLength(1)
  await page.goto('/version.json')
  const result = await page.evaluate(async ({ size, file }) => {
    const worker = new Worker('/assets/' + file, { type: 'module' })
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
      const built = await send({ type: 'patch', epoch: 1, patch: { reset: true, bookmarks, groups } }, 'patched')
      const hits = await send({ type: 'search', epoch: 1, reqId: 1, query: 'chongqing', opts: { kinds: 'bm' } }, 'search')
      const firstMs = performance.now() - t
      const cold = await send({ type: 'stats', reqId: 2 }, 'stats')
      const rag = await send({ type: 'rag', epoch: 1, reqId: 3, query: 'uniqueneedle', maxChunks: 1, neighbors: [] }, 'rag')
      await send({ type: 'patch', epoch: 2, patch: { reset: true } }, 'patched')
      const empty = await send({ type: 'rag', epoch: 2, reqId: 4, query: 'uniqueneedle', maxChunks: 1, neighbors: [] }, 'rag')
      return { docs: built.docs, firstMs, buildMs: built.ms, firstRagMs: rag.ms,
        hits: hits.hits.map(h => h.id), coldChunks: cold.stats.ragChunks,
        sources: rag.chunks.map(c => c.sourceId), remaining: empty.chunks.length }
    } finally { worker.terminate() }
  }, { size, file: files[0] })
  console.log(result)
  expect(result).toMatchObject({ docs: size + Math.floor(size / 10), hits: ['0'], coldChunks: 0, sources: ['0'], remaining: 0 })
})
