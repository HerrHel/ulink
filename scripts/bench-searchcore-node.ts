/**
 * bench-searchcore-node.ts — searchCore 在纯 Node（无 DOM / 无 jsdom）下的可用性、内存与延迟实测
 *
 * 用途：MCP / 开放 API 设计 P0①（docs/MCP_OPEN_API_DESIGN.md §6.1）——云函数 kb-api 能否复用 searchCore。
 * 走与 App 相同的 SlimDiffer → HybridSearchIndex / RagCore 流程，合成中英混合数据。
 *
 * 运行（打包成单文件后用纯 node 跑，保证不依赖 vite / jsdom）：
 *   node node_modules/esbuild/bin/esbuild scripts/bench-searchcore-node.ts --bundle --platform=node --format=esm --target=node20 --outfile=.bench/searchcore.mjs
 *   node --expose-gc .bench/searchcore.mjs 100000 lazy      # 实际路径，首次 AI 才建切片
 *   node --expose-gc .bench/searchcore.mjs 20000            # 对照组，预建 RAG
 *   node --expose-gc .bench/searchcore.mjs 20000 nopy,norag # 去拼音、去 RAG
 *   node --expose-gc --max-old-space-size=60 --max-semi-space-size=4 .bench/searchcore.mjs 2000   # 模拟 128MB 云函数
 */
import { HybridSearchIndex } from '../src/lib/searchCore/hybridIndex'
import { DeferredRag, RagCore } from '../src/lib/searchCore/ragIndex'
import { SlimDiffer, buildSlimContext } from '../src/lib/searchCore/slim'
import { pinyin } from 'pinyin-pro'

const N = Number(process.argv[2] || 20000)
const G = Math.round(N / 10)
const WORDS = ['设计', '工具', '前端', '数据库', '机器学习', '教程', '文档', '视频', '音乐', '学习', '笔记', '开源', '资源', '效率', '写作', 'React', 'Vue', 'Python', 'Rust', 'Docker', 'GitHub', 'Figma', 'Notion', 'API', 'CDN', 'AI']
let seed = 1227
const rnd = (n: number) => Math.floor(((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n)
const pick = () => WORDS[rnd(WORDS.length)]
const now = Date.now()
const cats = Array.from({ length: 20 }, (_, i) => ({ id: 'c' + i, name: '分类' + pick() + i, icon: '', color: '', order: i }))
const attrs = Array.from({ length: 10 }, (_, i) => ({ id: 'a' + i, name: '标签' + pick(), type: 'boolean' as const }))
const bms = Array.from({ length: N }, (_, i) => ({
  id: 'b' + i, title: `${pick()}${pick()} ${pick()} 第${i}号`, url: `https://site${rnd(3000)}.example.com/${pick()}/${i}`,
  icon: '', username: '', password: '', notes: `${pick()}相关的${pick()}资料，适合${pick()}。`.repeat(1 + rnd(3)),
  categoryId: 'c' + rnd(20), parentId: null, order: i, useCount: rnd(50),
  attributes: { ['a' + rnd(10)]: true, ['a' + rnd(10)]: true }, isExpanded: false, createdAt: now, updatedAt: now,
}))
const groups = Array.from({ length: G }, (_, i) => ({
  id: 'g' + i, name: `${pick()}笔记 ${i}`, categoryId: 'c' + rnd(20), icon: '', order: i, isExpanded: false,
  attributes: {}, bookmarkIds: Array.from({ length: 5 }, () => 'b' + rnd(N)),
  notes: `<h2>${pick()}</h2><p>${pick()}与${pick()}的对比，${pick()}的${pick()}方法。</p><ul><li>${pick()}</li><li>${pick()}</li></ul>`.repeat(1 + rnd(4)),
  updatedAt: now, useCount: 0, isPublic: false,
}))

const mb = () => Math.round(process.memoryUsage().heapUsed / 1024 / 1024)
const rss = () => Math.round(process.memoryUsage().rss / 1024 / 1024)
;(globalThis as any).gc?.()
const heap0 = mb()

const ctx = buildSlimContext(attrs as any, cats as any)
const live = new Set(bms.map(b => b.id))
const differ = new SlimDiffer()
let t = performance.now()
const patch: any = {}
differ.diffBookmarks(bms as any, ctx, patch)
differ.diffGroups(groups as any, ctx, id => live.has(id), patch)
const tSlim = performance.now() - t

const FLAGS = String(process.argv[3] || '')
const index = new HybridSearchIndex(FLAGS.includes('nopy') ? null : (pinyin as any))
const rag = FLAGS.includes('lazy') ? new DeferredRag(() => index.snapshot()) : new RagCore()
t = performance.now(); index.applyPatch(patch); const tIdx = performance.now() - t
t = performance.now(); if (!FLAGS.includes('norag')) rag.applyPatch(patch); const tRag = performance.now() - t
;(globalThis as any).gc?.()
const heap1 = mb()

const qs = ['设计工具', 'react', 'sheji', 'jiqixuexi', '数据库 教程', 'github 开源', 'AI 写作', 'docker', '效率', 'notion 笔记']
const lat: number[] = []
let hitsTotal = 0
for (let r = 0; r < 5; r++) for (const q of qs) {
  const s = performance.now()
  const hits = index.search(q, { kinds: 'both', limit: 20, highlights: true })
  lat.push(performance.now() - s); hitsTotal += hits.length
}
const ragLat: number[] = []
for (const q of qs) { const s = performance.now(); if (!FLAGS.includes('norag')) rag.query(q, 10); ragLat.push(performance.now() - s) }
const pct = (a: number[], p: number) => { const x = [...a].sort((m, n) => m - n); return x[Math.min(x.length - 1, Math.floor(x.length * p))].toFixed(1) }

// 增量：改 100 条后差量补丁
const changed = bms.slice(0, 100).map(b => ({ ...b, title: b.title + ' 已修改', updatedAt: now + 1 }))
t = performance.now()
const patch2: any = {}
differ.diffBookmarks([...changed, ...bms.slice(100)] as any, ctx, patch2)
differ.diffGroups(groups as any, ctx, id => live.has(id), patch2)
index.applyPatch(patch2); if (!FLAGS.includes('norag')) rag.applyPatch(patch2)
const tInc = performance.now() - t

console.log(JSON.stringify({
  flags: FLAGS, seed: 1227, N, groups: G, docs: index.stats().docs, ragChunks: rag.size,
  hasDom: typeof (globalThis as any).document !== 'undefined' || typeof (globalThis as any).window !== 'undefined',
  ms: { slim: Math.round(tSlim), buildIndex: Math.round(tIdx), buildRag: Math.round(tRag), incremental100: Math.round(tInc) },
  searchMs: { p50: pct(lat, 0.5), p95: pct(lat, 0.95), max: pct(lat, 1) },
  ragMs: { first: ragLat[0].toFixed(1), p50: pct(ragLat, 0.5), max: pct(ragLat, 1) },
  avgHits: (hitsTotal / lat.length).toFixed(1),
  heapMB: { before: heap0, afterIndex: heap1, indexCost: heap1 - heap0 }, rssMB: rss(),
}))
