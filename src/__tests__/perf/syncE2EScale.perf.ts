/**
 * 万级规模 Sync × E2E × IDB 全链路压测（`npm run bench:sync`）。
 *
 * 规模：默认 10,000 书签 + 1,000 笔记组（LV_BENCH_N 调书签数，组数恒为 N/10）。
 * 真实路径：真 WebCrypto（PBKDF2 600k + AES-256-GCM）、真 Pinia store、真 syncPush /
 * syncPull、真 Dexie（fake-indexeddb，内存实现：只反映调用次数与结构，不代表浏览器
 * IndexedDB 的绝对耗时）、内存云端端口（可注入 RTT、断网）。
 *
 * 只输出数字与观测结论，不设耗时门槛（机器负载抖动不该让 CI 误红）；行为性结论
 * （半密文残留、死信数、跳页）由 src/__tests__/composables/syncScaleGuards.test.ts 以断言锁定。
 *
 * 「主线程最长卡顿」= 5ms 间隔 setInterval 实测最大迟到（Node 下 WebCrypto 在线程池里
 * 跑，与浏览器把 AES/PBKDF2 放到后台线程的模型一致；能卡主线程的只剩 JS 侧的循环、
 * base64、对象拷贝与 Promise 调度）。
 */
import { describe, expect, it } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useDataStore } from '../../stores/data.js'
import { useSyncStore } from '../../stores/sync.js'
import { useAuthStore } from '../../stores/auth.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useE2E } from '../../composables/domain/useE2E.js'
import { deriveKey, encrypt } from '../../crypto.js'
import { clearAllSyncOps, syncOpsCount, enqueueSyncOps, drainSyncOps } from '../../stores/storage.js'
import { enqueueDirtyAsOps, pushFromQueue, __resetDeadUpserts } from '../../composables/domain/syncPush.js'
import { pullChanges } from '../../composables/domain/syncPull.js'
import { setSyncRemotePort, createMemorySyncPort } from '../../composables/domain/syncRemotePort.js'
import { toRemoteRow } from '../../composables/domain/useSyncMapping.js'
import { fetchAllPages, runPageQuery, type SyncRemotePort, type SyncPortResult } from '../../composables/domain/syncPortCore.js'
import { __testPendingSync } from '../../composables/domain/useCloudSync.js'
import { CAT_UNCATEGORIZED } from '../../config/constants.js'

const N = Number(process.env.LV_BENCH_N || 10000)
const G = Math.floor(N / 10)
const RTT_MS = Number(process.env.LV_BENCH_RTT || 0)
const rows: Array<[string, string]> = []
const out = (s: string) => { process.stdout.write(`${s}${String.fromCharCode(10)}`) }
const note = (k: string, v: string | number) => { rows.push([k, String(v)]); out(`  ${k.padEnd(44)} ${v}`) }

// ── 主线程卡顿探针 ──
function stallProbe() {
  let last = performance.now()
  let max = 0
  const h = setInterval(() => {
    const now = performance.now()
    max = Math.max(max, now - last - 5)
    last = now
  }, 5)
  return () => {
    clearInterval(h)
    // 纯微任务长循环可能一次定时器都没让出，最后一段也要计入。
    return Math.max(0, Math.round(Math.max(max, performance.now() - last - 5)))
  }
}
async function measure<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const stop = stallProbe()
  const heap0 = process.memoryUsage().heapUsed
  const t0 = performance.now()
  const result = await fn()
  const ms = Math.round(performance.now() - t0)
  const stall = stop()
  const heap = Math.round((process.memoryUsage().heapUsed - heap0) / 1048576)
  note(label, `${ms} ms（主线程最长卡顿 ${stall} ms，堆 Δ ${heap} MB）`)
  return result
}

// ── 数据集 ──
const LOREM = '与链压测笔记内容 lorem ipsum dolor sit amet '.repeat(4)
function makeBookmarks(n: number) {
  return Array.from({ length: n }, (_, i) => ({
    id: `b${i}`, title: `书签 ${i}`, url: `https://site${i}.example.com/p/${i}`, icon: '',
    username: i % 2 === 0 ? `user${i}@mail.com` : '', password: i % 3 === 0 ? btoa(`pw-${i}`) : '',
    notes: i % 4 === 0 ? `${LOREM}${i}` : '', categoryId: CAT_UNCATEGORIZED, parentId: null,
    order: i, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1000, updatedAt: 2000 + i,
  }))
}
function makeGroups(g: number, n: number) {
  return Array.from({ length: g }, (_, i) => ({
    id: `g${i}`, name: `笔记组 ${i}`, categoryId: CAT_UNCATEGORIZED, icon: '', order: i, isExpanded: false,
    attributes: {}, bookmarkIds: [`b${(i * 7) % n}`, `b${(i * 13) % n}`],
    notes: `<p>${LOREM.repeat(8)}</p><ul>${'<li>要点</li>'.repeat(20)}</ul>`, updatedAt: 3000 + i, useCount: 0,
  }))
}
function loadStore(bms: unknown[], grps: unknown[]) {
  const ds = useDataStore()
  ds.bookmarks = bms as never
  ds.siblingGroups = grps as never
  ds._syncMaps()
  ds._dirtyIds.clear(); ds._newIds.clear(); ds._changedFields.clear()
  return ds
}
function login(id = 'bench-user') {
  ;(useAuthStore() as unknown as { user: unknown }).user = { id, email: 'bench@example.com' }
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
}

/** 带 RTT、计量请求数与载荷字节的端口包装 */
function meteredPort(inner: SyncRemotePort, opts: { failAfter?: number; failMsg?: string } = {}) {
  const stats = { calls: 0, upsertCalls: 0, rows: 0, maxBytes: 0, totalBytes: 0, maxRows: 0 }
  const wrap = <A extends unknown[]>(name: keyof SyncRemotePort, f: (...a: A) => Promise<SyncPortResult<unknown>>) =>
    async (...a: A) => {
      stats.calls++
      if (opts.failAfter != null && stats.calls > opts.failAfter) throw new TypeError(opts.failMsg || 'Failed to fetch')
      if (RTT_MS) await new Promise(r => setTimeout(r, RTT_MS))
      if (name === 'upsert') {
        const row = a[1] as Record<string, unknown> | Array<Record<string, unknown>>
        const list = Array.isArray(row) ? row : [row]
        const bytes = new TextEncoder().encode(JSON.stringify(row)).length
        stats.upsertCalls++; stats.rows += list.length
        stats.maxBytes = Math.max(stats.maxBytes, bytes); stats.totalBytes += bytes
        stats.maxRows = Math.max(stats.maxRows, list.length)
      }
      return f(...a)
    }
  const port: SyncRemotePort = {
    upsert: wrap('upsert', inner.upsert.bind(inner)),
    update: wrap('update', inner.update.bind(inner)),
    delete: wrap('delete', inner.delete.bind(inner)),
    selectSince: wrap('selectSince', inner.selectSince.bind(inner)) as SyncRemotePort['selectSince'],
    selectSoftDeleted: wrap('selectSoftDeleted', inner.selectSoftDeleted.bind(inner)) as SyncRemotePort['selectSoftDeleted'],
    selectAllIds: wrap('selectAllIds', inner.selectAllIds.bind(inner)) as SyncRemotePort['selectAllIds'],
    selectGraveyardIds: wrap('selectGraveyardIds', inner.selectGraveyardIds.bind(inner)) as SyncRemotePort['selectGraveyardIds'],
  }
  return { port, stats }
}

describe(`Sync × E2E × IDB 万级压测（${N} 书签 + ${G} 笔记组）`, () => {
  it('E2E：首次开启 / 解锁补解密 / 修改主密码', async () => {
    setActivePinia(createPinia())
    const bms = makeBookmarks(N)
    const grps = makeGroups(G, N)
    loadStore(bms, grps)
    const e2e = useE2E()
    out('\n── E2E 批量加解密 ──')

    await measure('setupMasterPassword（未登录，仅 PBKDF2+canary）', () => e2e.setupMasterPassword('bench-password-1'))
    const legacyPw = useDataStore().bookmarks.filter(b => typeof b.password === 'string' && b.password !== '').length
    note('  开启后仍为 base64 明文串的密码条数', legacyPw)
    expect(legacyPw).toBe(0)

    // 模拟「锁定期间从云端拉来的密文」：username 与 legacy notes 都是三段密文留在 store
    const key = useE2EStore().cryptoKey as CryptoKey
    const ds = useDataStore()
    await measure(`预置 ${N} 条 username 密文（encrypt ×${N / 2 + N / 4}）`, async () => {
      for (let i = 0; i < ds.bookmarks.length; i += 500) {
        await Promise.all(ds.bookmarks.slice(i, i + 500).map(async b => {
          if (b.username) b.username = await encrypt(b.username, key)
          if (b.notes) b.notes = await encrypt(b.notes, key)
        }))
      }
    })
    e2e.lock()
    await measure('unlock（PBKDF2 + decryptStoreItems 全库补解密）', () => e2e.unlock('bench-password-1'))
    const residual = ds.bookmarks.filter(b => /^[A-Za-z0-9+/=]{44}\./.test(String(b.username))).length
    note('  解锁后 username 仍为密文的条数', residual)
    expect(residual).toBe(0)

    await measure('changeMasterPassword（未登录：重加密 + IDB 落盘）', () => e2e.changeMasterPassword('bench-password-1', 'bench-password-2'))
    const objPw = ds.bookmarks.filter(b => b.password && typeof b.password === 'object').length
    note('  改密后 EncryptedPassword 对象条数', objPw)
    e2e.lock()
  })

  it('Sync：万级首次全量 push（批量 upsert 载荷）', async () => {
    setActivePinia(createPinia())
    __testPendingSync.clear(); __resetDeadUpserts()
    await clearAllSyncOps()
    login()
    const ds = loadStore(makeBookmarks(N), makeGroups(G, N))
    out('\n── 首次全量 push ──')
    for (const b of ds.bookmarks) { ds._markDirty(b.id); ds._newIds.add(b.id) }
    for (const g of ds.siblingGroups) { ds._markDirty(g.id); ds._newIds.add(g.id) }
    await measure(`enqueueDirtyAsOps（${N + G} 条入 IDB 队列）`, () => enqueueDirtyAsOps())
    note('  队列条数', await syncOpsCount())
    const { port, stats } = meteredPort(createMemorySyncPort())
    setSyncRemotePort(port)
    const ok = await measure('pushFromQueue（全量 upsert）', () => pushFromQueue())
    note('  结果', ok ? '成功' : `失败：${useSyncStore().syncError}`)
    note('  upsert 请求数 / 总请求数', `${stats.upsertCalls} / ${stats.calls}`)
    expect(ok).toBe(true)
    expect(stats.rows).toBe(N + G)
    if (N === 10000) expect(stats.calls).toBeLessThanOrEqual(2660)
    note('  单请求最大行数 / 最大载荷', `${stats.maxRows} 行 / ${(stats.maxBytes / 1024).toFixed(1)} KB`)
    note('  总上行载荷', `${(stats.totalBytes / 1048576).toFixed(2)} MB`)
    note('  按 8 并发 × 150ms RTT 估算墙钟', `${Math.round(stats.calls / 8 * 0.15)} s`)
    setSyncRemotePort(null)
  })

  it('Sync：push 中途断网（连续 3 轮）', async () => {
    setActivePinia(createPinia())
    __testPendingSync.clear(); __resetDeadUpserts()
    await clearAllSyncOps()
    login()
    const ds = loadStore(makeBookmarks(N), makeGroups(G, N))
    out('\n── push 中途断网 ──')
    for (const b of ds.bookmarks) ds._markDirty(b.id)
    for (const g of ds.siblingGroups) ds._markDirty(g.id)
    await enqueueDirtyAsOps()
    const total = await syncOpsCount()
    const remote = createMemorySyncPort()
    for (let round = 1; round <= 3; round++) {
      const { port, stats } = meteredPort(remote, { failAfter: round === 1 ? 200 : 0 })
      setSyncRemotePort(port)
      await measure(`第 ${round} 轮 pushFromQueue（第 1 轮 200 次请求后断网，之后全断）`, () => pushFromQueue())
      note(`  第 ${round} 轮请求数 / 剩余队列`, `${stats.calls} / ${await syncOpsCount()}`)
      expect(remote.upserts.length + await syncOpsCount()).toBe(total)
      if (round > 1) expect(stats.calls).toBeLessThanOrEqual(10) // 8 个并发批次 + 至多 2 条单行探测
    }
    const dead = JSON.parse(localStorage.getItem('lv_sync_dead_upserts') || '[]').length
    note('  3 轮后仍在队列（未丢）', `${await syncOpsCount()} / ${total}`)
    note('  死信补推记录条数', dead)
    expect(dead).toBe(0)
    setSyncRemotePort(remote)
    if (await syncOpsCount()) expect(await pushFromQueue()).toBe(true)
    expect(await syncOpsCount()).toBe(0)
    const actual = new Map(remote.upserts.map(({table, row}) => [table + ':' + row.id, row]))
    expect(actual.size).toBe(total)
    for (const b of ds.bookmarks) {
      expect(actual.get('bookmarks:' + b.id)).toEqual(toRemoteRow('bookmark', { ...b, _userId: 'bench-user' }, false))
    }
    for (const g of ds.siblingGroups) {
      expect(actual.get('sibling_groups:' + g.id)).toEqual(toRemoteRow('group', { ...g, _userId: 'bench-user' }, false))
    }
    setSyncRemotePort(null)
  })

  it('Sync：万级首次全量 pull（已解锁，含 username 密文）', async () => {
    setActivePinia(createPinia())
    __testPendingSync.clear()
    await clearAllSyncOps()
    login()
    loadStore([], [])
    const e2e = useE2E()
    out('\n── 首次全量 pull ──')
    const salt = crypto.getRandomValues(new Uint8Array(32))
    const key = await deriveKey('pull-pw', salt)
    useE2EStore().setEnabled(true); useE2EStore().setKey(key); useE2EStore().setUnlocked(true)
    const bms = makeBookmarks(N)
    for (let i = 0; i < bms.length; i += 500) {
      await Promise.all(bms.slice(i, i + 500).map(async b => { if (b.username) b.username = await encrypt(b.username, key) }))
    }
    const bmRows = bms.map(b => toRemoteRow('bookmark', { ...b, _userId: 'bench-user' } as never, true))
    const grRows = makeGroups(G, N).map(g => toRemoteRow('group', { ...g, _userId: 'bench-user' } as never, true))
    const { port, stats } = meteredPort(createMemorySyncPort({
      sinceRows: { bookmarks: bmRows as never, sibling_groups: grRows as never },
      allIds: { bookmarks: bmRows.map(r => ({ id: String(r.id) })), sibling_groups: grRows.map(r => ({ id: String(r.id) })) },
    }))
    setSyncRemotePort(port)
    const ok = await measure('pullChanges(full)（解密 + merge + 落盘）', () => pullChanges(true))
    const ds = useDataStore()
    note('  结果 / 本地条数', `${ok ? '成功' : useSyncStore().syncError} / ${ds.bookmarks.length} + ${ds.siblingGroups.length}`)
    note('  请求数', stats.calls)
    expect(ok).toBe(true)
    expect(ds.bookmarks).toHaveLength(N)
    expect(ds.siblingGroups).toHaveLength(G)
    void e2e
    setSyncRemotePort(null)
  })

  it('Sync：分页期间他端物理删除后重新读取，存活集合一致', async () => {
    out('\n── 分页一致性 ──')
    const table = Array.from({ length: 2500 }, (_, i) => ({ id: `id${String(i).padStart(5, '0')}` }))
    let page = 0
    const res = await fetchAllPages<{ id: string }>((from, to) => {
      page++
      if (page === 2) table.splice(10, 1) // 第 1 页已取走的一行被他端彻底删除
      const sorted = [...table].sort((a, b) => a.id.localeCompare(b.id))
      return Promise.resolve({ data: sorted.slice(from, to + 1), error: null, hasRange: true })
    })
    const got = new Set((res.data || []).map(r => r.id))
    const missing = table.filter(r => !got.has(r.id)).map(r => r.id)
    note('  存活但未返回的 id', missing.join(', ') || '无')
    expect(res.error).toBeNull()
    expect(res.data).toEqual(table)
    void runPageQuery; void enqueueSyncOps; void drainSyncOps
  })

  it('汇总', () => {
    out('\n── 汇总 ──')
    for (const [k, v] of rows) out(`${k} | ${v}`)
  })
})
