/**
 * searchClient.ts — 大规模检索引擎的主线程客户端（Worker 常驻管线 + 本地降级）
 *
 * 分工：
 * - 书签数 < LARGE_SCALE_THRESHOLD：search.ts 继续走原 Fuse 路径（小库延迟最低、行为最成熟）；
 * - ≥ 阈值：交给 searchCore 的增量倒排引擎。浏览器里跑在常驻 Web Worker，主线程只做
 *   「指纹差量 + 发补丁 + 读缓存」；无 Worker 环境（jsdom / 老内核 / Worker 启动失败）
 *   退化为同进程同步执行——同一套增量引擎，单条 CRUD 仍是 O(文档长度)，不会回到整表重建。
 *
 * 同步 getter 如何接异步 Worker：
 * Pinia getter / computed 必须同步返回。这里用「响应式结果缓存」桥接：
 * query() 先读 `resultTick`（让调用它的 computed 建立依赖），命中缓存直接返回；未命中则
 * 发请求并返回 null（调用方用 includes 降级或上一版本的陈旧结果先顶上），Worker 回包写入缓存
 * 并递增 resultTick → 依赖它的 getter / computed 自动重算拿到正式结果。
 */
import { inPrivateSpace } from './privateSpace.js'
import { getInstanceOwner, isWriteAllowed } from './dataOwner.js'
import { shallowRef } from 'vue'
import type { Bookmark, SiblingGroup, Category, CustomAttribute } from '../types.js'
import type { HybridSearchIndex } from './searchCore/hybridIndex.js'
import type { DeferredRag } from './searchCore/ragIndex.js'
import { SlimDiffer, buildSlimContext, isEmptyPatch } from './searchCore/slim.js'
import type { PinyinArrayFn } from './searchCore/text.js'
import type {
  DataPatch, RagChunk, RagNeighbor, SearchHit, SearchOptions, WorkerRequest, WorkerResponse,
} from './searchCore/types.js'

/** 切换到大规模引擎的书签数阈值（组按 1/4 折算） */
let LARGE_SCALE_THRESHOLD = 3000
/** Worker 回包超时：超时后本次查询按未命中处理（调用方已有降级结果），不阻塞 UI */
const WORKER_TIMEOUT_MS = 4000
const CACHE_MAX = 64

export function setLargeScaleThreshold(n: number): void { LARGE_SCALE_THRESHOLD = n }
export function getLargeScaleThreshold(): number { return LARGE_SCALE_THRESHOLD }

export interface EngineStats {
  engine: 'worker' | 'local' | 'none'
  epoch: number
  docs: number
  lastPatchMs: number
  lastSearchMs: number
  lastRagMs: number
}

type Pending = { resolve: (v: unknown) => void; timer: ReturnType<typeof setTimeout> }

class LargeScaleSearchClient {
  /** 结果到达计数：getter / computed 读它建立响应式依赖 */
  readonly resultTick = shallowRef(0)

  private engine: 'worker' | 'local' | 'loading' | 'none' = 'none'
  /** 本地引擎懒加载完成的 Promise（引擎代码不进首屏 data 分包） */
  private localReady: Promise<void> | null = null
  private worker: Worker | null = null
  private local: { index: HybridSearchIndex; rag: DeferredRag } | null = null
  private differ = new SlimDiffer()
  private epoch = 0
  private reqSeq = 0
  private pending = new Map<number, Pending>()
  private inflight = new Set<string>()
  private cache = new Map<string, SearchHit[]>()
  /** 同查询的上一版结果（stale-while-revalidate，避免 CRUD 后一帧闪成降级结果） */
  private lastGood = new Map<string, SearchHit[]>()
  /** 每种查询形态（kinds/limit/高亮…）最近一次 Worker 回包结果 */
  private lastByShape = new Map<string, SearchHit[]>()

  private bmRef: Bookmark[] | null = null
  private bmVersion = Number.NaN
  private grpRef: SiblingGroup[] | null = null
  private grpVersion = Number.NaN
  private attrRef: CustomAttribute[] | null = null
  private categories: Category[] = []
  private generation = 0
  private building = false
  private ragReady = false
  private liveIds = new Set<string>()
  private stats: EngineStats = { engine: 'none', epoch: 0, docs: 0, lastPatchMs: 0, lastSearchMs: 0, lastRagMs: 0 }

  /** 当前数据规模是否应由大规模引擎接管 */
  shouldHandle(bookmarkCount: number, groupCount = 0): boolean {
    return bookmarkCount + groupCount * 4 >= LARGE_SCALE_THRESHOLD
  }

  getStats(): EngineStats {
    return { ...this.stats, engine: this.engine === 'loading' ? 'none' : this.engine, epoch: this.epoch }
  }

  /** 等本地引擎（及其拼音库）就绪；Worker 模式立即返回。测试与需要确定性结果的调用方使用 */
  async whenReady(): Promise<void> {
    if (this.localReady) await this.localReady
  }

  /** 分类名只影响图谱标签与 RAG 切片的分类字段；调用方有就喂，名字变化由指纹识别 */
  setCategories(categories: Category[]): void {
    if (categories !== this.categories) {
      this.categories = categories
      // 分类名进指纹：强制下一次同步重新比对
      this.bmVersion = Number.NaN
      this.grpVersion = Number.NaN
    }
  }

  // ───────────── 数据同步 ─────────────

  /**
   * 把最新数据同步进引擎（只发变化项）。version 是 dataStore._searchVersion：
   * 同版本 + 同数组引用直接跳过；version < 0（调用方不知道版本）每次都比指纹。
   */
  sync(input: {
    bookmarks?: Bookmark[]
    groups?: SiblingGroup[]
    bookmarkMap?: Record<string, Bookmark>
    customAttributes: CustomAttribute[]
  }, version = -1): void {
    this.ensureEngine()
    // 本地引擎尚在懒加载：不做差量（否则指纹记下了却没落地），加载完成后 reset 触发全量重发
    if (this.engine === 'loading') return
    const attrsChanged = input.customAttributes !== this.attrRef
    const ctx = buildSlimContext(input.customAttributes, this.categories)
    const patch: DataPatch = {}

    let bookmarks = input.bookmarks
    const bmStale = !bookmarks
      ? this.bmRef === null || (version < 0 || version !== this.bmVersion)
      : version < 0 || version !== this.bmVersion || bookmarks !== this.bmRef || attrsChanged
    if (bmStale) {
      if (!bookmarks && input.bookmarkMap) bookmarks = Object.values(input.bookmarkMap)
      if (bookmarks) {
        this.differ.diffBookmarks(bookmarks, ctx, patch)
        this.liveIds = new Set()
        for (const b of bookmarks) if (b && !b.deletedAt) this.liveIds.add(b.id)
        this.bmRef = input.bookmarks || this.bmRef
        this.bmVersion = version
      }
    }
    const groups = input.groups
    if (groups && (version < 0 || version !== this.grpVersion || groups !== this.grpRef || attrsChanged || bmStale)) {
      const live = this.liveIds
      this.differ.diffGroups(groups, ctx, id => live.has(id), patch)
      this.grpRef = groups
      this.grpVersion = version
    }
    this.attrRef = input.customAttributes
    if (isEmptyPatch(patch)) return
    this.epoch++
    this.cache.clear()
    this.inflight.clear()
    if (this.engine === 'worker' && this.worker) {
      if (patch.reset) {
        this.building = true
        this.ragReady = false
      }
      const cacheOwner = patch.reset && !inPrivateSpace() && isWriteAllowed() ? getInstanceOwner() : undefined
      this.post({ type: 'patch', epoch: this.epoch, patch, cacheOwner })
    } else if (this.local) {
      const t0 = performance.now()
      this.local.index.applyPatch(patch)
      this.local.rag.applyPatch(patch)
      this.stats.lastPatchMs = performance.now() - t0
      this.stats.docs = this.local.index.stats().docs
    }
  }

  /** 数据整体替换（导入 / 换仓 / clearSearchCache）：下次同步全量重发 */
  reset(): void {
    this.generation++
    this.epoch++
    this.liveIds.clear()
    this.ragReady = false
    this.building = false
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.resolve(null) }
    this.pending.clear()
    if (this.worker) this.post({ type: 'patch', epoch: this.epoch, patch: { reset: true } })
    this.local?.index.clear()
    this.local?.rag.applyPatch({ reset: true })
    this.differ.reset()
    this.bmRef = null; this.grpRef = null; this.attrRef = null
    this.bmVersion = Number.NaN; this.grpVersion = Number.NaN
    this.cache.clear(); this.lastGood.clear(); this.lastByShape.clear(); this.inflight.clear()
  }

  // ───────────── 查询 ─────────────

  /**
   * 同步查询：命中缓存返回结果；Worker 模式下未命中返回 null 并在后台发起请求
   * （回包后 resultTick 递增，调用方的 computed 自动重算）。本地模式恒同步出结果。
   */
  query(q: string, opts: SearchOptions): { hits: SearchHit[]; stale: boolean } | null {
    void this.resultTick.value
    const query = q.trim()
    if (!query) return { hits: [], stale: false }
    const shape = `${opts.kinds}|${opts.limit ?? ''}|${opts.groupLimit ?? ''}|${opts.highlights ? 1 : 0}|${opts.expandGraph ? 1 : 0}`
    const okey = `${shape}|${query}`
    const key = `${this.epoch}|${okey}`
    const hit = this.cache.get(key)
    if (hit) return { hits: hit, stale: false }

    if (this.engine === 'local' && this.local) {
      const t0 = performance.now()
      const hits = this.local.index.search(query, opts)
      this.stats.lastSearchMs = performance.now() - t0
      this.remember(key, okey, hits)
      return { hits, stale: false }
    }
    if (this.engine === 'worker' && this.worker && !this.inflight.has(key)) {
      const generation = this.generation
      this.inflight.add(key)
      const epoch = this.epoch
      this.request<{ hits: SearchHit[]; epoch: number } | null>(reqId => ({ type: 'search', reqId, epoch, query, opts }))
        .then(res => {
          this.inflight.delete(key)
          if (!res || generation !== this.generation) return
          this.remember(`${res.epoch}|${okey}`, okey, res.hits, shape)
          // 过期 epoch 的结果只进 lastGood，不触发重算以免覆盖更新的查询
          if (res.epoch === this.epoch) this.resultTick.value++
        })
    }
    // 回包前的过渡结果（Worker 往返通常 <10ms）：
    // 1) 同查询的上一版本结果（CRUD 后）；2) 同类查询最近一次的结果（边输边搜：
    //    多打一个字结果集只会收窄，沿用上一次比整表 includes 降级更稳、主线程零扫描）。
    // 两者都没有（首次查询）才返回 null 让调用方降级。
    const stale = this.lastGood.get(okey) || this.lastByShape.get(shape)
    return stale ? { hits: stale, stale: true } : null
  }

  /** 建议列表的这个词是否还没算完（此刻 query 给的是上一个词的过渡结果） */
  isPending(q: string): boolean {
    const head = `${this.epoch}|both|`
    for (const key of this.inflight) if (key.startsWith(head) && key.endsWith(`|${q}`)) return true
    return false
  }

  /** 异步查询（AI 对话等可等待的场景） */
  async queryAsync(q: string, opts: SearchOptions): Promise<SearchHit[]> {
    const generation = this.generation
    const now = this.query(q, opts)
    if (now && !now.stale) return now.hits
    if (this.engine !== 'worker' || !this.worker) return now?.hits || []
    const epoch = this.epoch
    const res = await this.request<{ hits: SearchHit[] } | null>(reqId => ({ type: 'search', reqId, epoch, query: q.trim(), opts }))
    return generation === this.generation ? res?.hits || now?.hits || [] : []
  }

  /** 端侧 RAG 召回（Worker 内 BM25 + 概念本体 + 图谱邻居） */
  async ragQuery(q: string, maxChunks: number, neighbors: RagNeighbor[]): Promise<RagChunk[] | null> {
    if (this.engine === 'local' && this.local) {
      const t0 = performance.now()
      const out = this.local.rag.query(q, maxChunks, neighbors)
      this.stats.lastRagMs = performance.now() - t0
      return out
    }
    if (this.engine !== 'worker' || !this.worker) return null
    const epoch = this.epoch
    const generation = this.generation
    const res = await this.request<{ chunks: RagChunk[] } | null>(reqId => ({ type: 'rag', reqId, epoch, query: q, maxChunks, neighbors }))
    return res && generation === this.generation ? res.chunks : null
  }

  // ───────────── 引擎生命周期 ─────────────

  private ensureEngine(): void {
    if (this.engine !== 'none') return
    if (typeof Worker !== 'undefined') {
      try {
        const w = new Worker(new URL('./searchCore/search.worker.js', import.meta.url), { type: 'module' })
        w.onmessage = (e: MessageEvent<WorkerResponse>) => this.onMessage(e.data)
        w.onerror = (e) => {
          console.warn('[searchClient]', e?.message || e)
          this.fallbackToLocal()
        }
        this.worker = w
        this.engine = 'worker'
        return
      } catch (e) {
        console.warn('[searchClient]', e)
      }
    }
    this.startLocal()
  }

  /**
   * 同进程降级引擎：引擎代码 + 拼音库一起懒加载（加载期间 query 返回 null，调用方用 includes 降级）。
   * 加载完成后用积压的全量数据重建，并递增 resultTick 让依赖它的 computed 重算。
   */
  private startLocal(): void {
    this.engine = 'loading'
    this.localReady = Promise.all([
      import('./searchCore/hybridIndex.js'),
      import('./searchCore/ragIndex.js'),
      import('./pinyin.js').catch(() => null),
    ]).then(([hi, ri, pyMod]) => {
      const index = new hi.HybridSearchIndex(pyMod ? (pyMod.pinyin as unknown as PinyinArrayFn) : null)
      this.local = { index, rag: new ri.DeferredRag(() => index.snapshot()) }
      this.engine = 'local'
      // 加载期间的补丁没有落地：下次 sync 全量重发
      this.reset()
      this.resultTick.value++
    }).catch((e) => {
      console.warn('[searchClient]', e)
      this.engine = 'none'
      this.localReady = null
    })
  }

  private fallbackToLocal(): void {
    try { this.worker?.terminate() } catch { /* 忽略 */ }
    this.worker = null
    this.startLocal()
    // 本地引擎是空的：下次 sync 全量重发
    this.reset()
    this.resultTick.value++
  }

  private onMessage(msg: WorkerResponse): void {
    switch (msg.type) {
      case 'patched':
        if (msg.epoch !== this.epoch) return
        this.building = false
        this.stats.lastPatchMs = msg.ms
        this.stats.docs = msg.docs
        return
      case 'search':
        this.stats.lastSearchMs = msg.ms
        this.settle(msg.reqId, { hits: msg.hits, epoch: msg.epoch })
        return
      case 'rag':
        if (msg.epoch === this.epoch) this.ragReady = true
        this.stats.lastRagMs = msg.ms
        this.settle(msg.reqId, { chunks: msg.chunks })
        return
      case 'stats':
        this.settle(msg.reqId, msg.stats)
        return
      case 'error':
        console.warn('[searchClient]', msg.message)
        if (msg.reqId !== undefined) this.settle(msg.reqId, null)
        return
      default:
    }
  }

  private request<T>(build: (reqId: number) => WorkerRequest): Promise<T> {
    const reqId = ++this.reqSeq
    return new Promise<T>(resolve => {
      const request = build(reqId)
      // 大库首次建索引可能超过平时的 4 秒，普通查询仍使用原超时。
      const cold = this.building || (request.type === 'rag' && !this.ragReady)
      const timer = setTimeout(() => {
        this.pending.delete(reqId)
        resolve(null as T)
      }, cold ? 30000 : WORKER_TIMEOUT_MS)
      this.pending.set(reqId, { resolve: resolve as (v: unknown) => void, timer })
      this.post(request)
    })
  }

  private settle(reqId: number, value: unknown): void {
    const p = this.pending.get(reqId)
    if (!p) return
    clearTimeout(p.timer)
    this.pending.delete(reqId)
    p.resolve(value)
  }

  private post(msg: WorkerRequest): void {
    try {
      this.worker?.postMessage(msg)
    } catch (e) {
      console.warn('[searchClient]', e)
      this.fallbackToLocal()
    }
  }

  private remember(key: string, okey: string, hits: SearchHit[], shape?: string): void {
    const put = (map: Map<string, SearchHit[]>, k: string) => {
      map.delete(k)
      map.set(k, hits)
      // 大范围匹配可能返回整库。给并行的书签、组和建议查询保留最近四份，避免反复失效。
      let total = 0
      for (const rows of map.values()) total += rows.length
      while (map.size > CACHE_MAX || (map.size > 4 && total > 16000)) {
        const [old, rows] = map.entries().next().value!
        map.delete(old)
        total -= rows.length
      }
    }
    put(this.cache, key)
    put(this.lastGood, okey)
    if (shape) put(this.lastByShape, shape)
  }

  /** 仅测试用：销毁引擎回到初始态 */
  _resetForTest(): void {
    if (import.meta.env.PROD) return
    try { this.worker?.terminate() } catch { /* 忽略 */ }
    this.worker = null
    this.local = null
    this.engine = 'none'
    this.localReady = null
    this.epoch = 0
    this.reset()
  }
}

export const largeScaleSearch = new LargeScaleSearchClient()
