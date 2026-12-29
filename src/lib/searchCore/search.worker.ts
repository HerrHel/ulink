/**
 * search.worker.ts — 常驻检索 Worker（关键词/拼音倒排 + 标签图谱 + RAG）
 *
 * 生命周期：首次需要时由 searchClient 创建，页面存续期间常驻，持有两份增量索引：
 *   HybridSearchIndex（搜索框 / 建议列表 / 命令面板）+ DeferredRag（AI 对话端侧 RAG）。
 * 主线程只发增量补丁与查询，重活（拼音、倒排、打分）全部在此线程完成，主线程零阻塞。
 *
 * 顺序保证：postMessage 天然 FIFO，且本文件串行处理（拼音库未就绪前消息排队），
 * 因此某个 epoch 的查询一定在该 epoch 的补丁之后执行。
 */
import { openPostings } from './postingCache.js'
import { HybridSearchIndex } from './hybridIndex.js'
import { DeferredRag } from './ragIndex.js'
import type { PinyinArrayFn } from './text.js'
import type { WorkerRequest, WorkerResponse } from './types.js'

const index = new HybridSearchIndex(null)
const rag = new DeferredRag(() => index.snapshot())
let docCount = 0

const post = (msg: WorkerResponse) => (self as unknown as Worker).postMessage(msg)

let queue: WorkerRequest[] = []
let ready = false

let generation = 0
let saved = 0
async function handle(req: WorkerRequest, ticket: number): Promise<void> {
  try {
    switch (req.type) {
      case 'patch': {
        const t0 = performance.now()
        const { patch, cacheOwner } = req
        const size = (patch.bookmarks?.length ?? 0) + (patch.groups?.length ?? 0)
        let cache: Awaited<ReturnType<typeof openPostings>> | undefined
        if (patch.reset && cacheOwner !== undefined && size >= 10000 && index.hasPinyin) {
          cache = await Promise.race([
            openPostings(cacheOwner, patch, size).catch(() => undefined),
            new Promise<undefined>(resolve => setTimeout(resolve, 2000)),
          ])
        }
        if (cache?.postings) index.restore(patch, cache.postings)
        else index.applyPatch(patch)
        saved = 0
        if (cache && !cache.postings && generation === ticket) {
          const current = () => ticket === generation
          setTimeout(() => {
            if (current()) cache.save(index.postingLists, current).then(ok => {
              if (ok && current()) saved = 1
            }).catch(() => { /* 额度不足，继续使用内存索引 */ })
          }, 0)
        }
        rag.applyPatch(req.patch)
        docCount = index.stats().docs
        post({ type: 'patched', epoch: req.epoch, ms: performance.now() - t0, docs: docCount, restored: !!cache?.postings })
        break
      }
      case 'search': {
        const t0 = performance.now()
        const hits = index.search(req.query, req.opts)
        post({ type: 'search', reqId: req.reqId, epoch: req.epoch, hits, ms: performance.now() - t0 })
        break
      }
      case 'rag': {
        const t0 = performance.now()
        const chunks = rag.query(req.query, req.maxChunks, req.neighbors)
        post({ type: 'rag', reqId: req.reqId, epoch: req.epoch, chunks, ms: performance.now() - t0 })
        break
      }
      case 'stats': {
        post({ type: 'stats', reqId: req.reqId, stats: { ...index.stats(), ragChunks: rag.size, saved } })
        break
      }
    }
  } catch (e) {
    post({ type: 'error', reqId: 'reqId' in req ? req.reqId : undefined, message: String((e as Error)?.message || e) })
  }
}

// 异步读盘期间维持 FIFO，补丁或换库一到即取消过时的写盘。
let tail = Promise.resolve()
function enqueue(req: WorkerRequest) {
  const ticket = req.type === 'patch' ? ++generation : generation
  tail = tail.then(() => handle(req, ticket))
}

self.onmessage = (e: MessageEvent<WorkerRequest>) => {
  if (!ready) { queue.push(e.data); return }
  enqueue(e.data)
}

// 拼音库在 Worker 内动态加载（与主线程分包互不阻塞）；加载失败则无拼音继续服务
import('../pinyin.js')
  .then(mod => { index.setPinyin(mod.pinyin as unknown as PinyinArrayFn) })
  .catch(() => { /* 无拼音降级：原文/网址/属性检索照常 */ })
  .finally(() => {
    ready = true
    const pending = queue
    queue = []
    for (const req of pending) enqueue(req)
    post({ type: 'ready' })
  })
