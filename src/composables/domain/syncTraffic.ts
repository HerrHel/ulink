import type { RdbClient } from '../../lib/cloudbase.js'
import type { SyncRemotePort, SyncTable, SyncPortError, SyncPortResult } from './syncPortCore.js'
import { isBusy } from './syncBusy.ts'
import { classifySyncError } from './syncCircuit.js'

// SDK 没有取消接口，只对只读增量查询限定等待时间。迟到的结果不能更新缓存。
async function boundedDelta<T>(send: () => PromiseLike<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([send(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(Error('同步连接超时')), 15000)
    })])
  } finally { clearTimeout(timer) }
}

// 每个 CloudBase 端口一条队列。只调整尚未发送的不同请求，不重试已经发出的写入。
const priority = { confirm: 0, write: 1, pull: 2, inventory: 3 }
type Kind = keyof typeof priority
type Ticket = { kind: Kind; at: number; start: () => void; reject: (e: Error) => void }

export { isBusy } from './syncBusy.ts'

export function createSyncTraffic() {
  const queue: Ticket[] = []
  let limit = 8, active = 0, good = 0, next = 0, penalty = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  const score = (t: Ticket, now: number) => Math.max(0, priority[t.kind] - Math.floor((now - t.at) / 2000))
  function pump() {
    if (timer) { clearTimeout(timer); timer = undefined }
    while (active < limit && queue.length) {
      const now = Date.now()
      if (now < next) {
        timer = setTimeout(pump, next - now)
        return
      }
      let best = 0
      for (let i = 1; i < queue.length; i++) {
        if (score(queue[i], now) < score(queue[best], now)) best = i
      }
      active++
      queue.splice(best, 1)[0].start()
    }
  }
  function finish(error: unknown, ms: number) {
    active--
    const busy = isBusy(error)
    const now = Date.now()
    if (busy) {
      // 未发出的写入交还持久化队列，保留已经发出的写后确认。
      for (let i = queue.length - 1; i >= 0; i--) {
        if (queue[i].kind === 'write') queue.splice(i, 1)[0].reject(new Error('503 sync busy'))
      }
    }
    if (busy || ms >= 2000) {
      good = 0
      // 同一波慢请求只减半一次，错开各客户端恢复的时刻。
      if (now >= next) {
        limit = Math.max(1, Math.floor(limit / 2))
        if (busy) penalty = Math.min(5, penalty + 1)
        next = now + Math.ceil((busy ? 500 * 2 ** penalty : 200) * (0.75 + Math.random() / 2))
      }
    } else if (!error && ms < 1000 && now >= next) {
      if (++good >= 16) {
        limit = Math.min(8, limit + 1)
        penalty = Math.max(0, penalty - 1)
        good = 0
      }
    } else good = 0
    pump()
  }
  function run<T extends { error: unknown }>(kind: Kind, send: () => PromiseLike<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      if (queue.length >= 64) {
        reject(new Error('503 sync queue full'))
        return
      }
      queue.push({ kind, reject, at: Date.now(), start() {
        const started = performance.now()
        void Promise.resolve().then(send).then(r => {
          finish(r.error, performance.now() - started)
          resolve(r)
        }, e => {
          finish(e, performance.now() - started)
          reject(e)
        })
      } })
      pump()
    })
  }
  // 缓存仅存于当前端口，重放时重新解析，合并过程不会改写下一轮的数据。
  let cached: { uid: string; tag: string; text: string } | undefined
  let unsupported = false
  async function delta(db: RdbClient, port: SyncRemotePort, tables: SyncTable[], uid: string, since: number) {
    if (cached?.uid !== uid) cached = undefined
    const previous = cached
    port.slowPoll = true
    if (!unsupported) {
      const read = () => run('pull', () => boundedDelta(() => db.rpc<Record<string, unknown>>('sync_delta_v1', {
        p_since: new Date(since).toISOString(), p_known: previous?.tag ?? null,
      })))
      const online = () => globalThis.navigator?.onLine !== false
      const { data, error } = await read().then(r => {
        if (r.error && classifySyncError(r.error.message) === 'network') throw r.error
        return r
      }).catch(async (e: unknown) => {
        const message = String((e as { message?: string })?.message ?? e)
        if (!online() || isBusy(e) || classifySyncError(message) !== 'network') throw e
        await new Promise(resolve => setTimeout(resolve, 400 + Math.random() * 400))
        if (!online()) throw e
        return read()
      })
      if (!error) {
        if (data?.owner !== uid) throw Error('同步账户不匹配')
        const batch: Record<string, unknown> = previous && data.unchanged === previous.tag
          ? JSON.parse(previous.text) : data
        if (typeof batch.tag !== 'string' || !batch.tag) throw Error('同步响应缺少版本')
        const pages = tables.map(table => {
          const rows = batch[table]
          if (rows === null) return null
          if (!Array.isArray(rows) || rows.length > 64 || rows.some(row =>
            row?.user_id !== uid || !row.id || !(Date.parse(row.updated_at) >= Math.floor(since)))
            || new Set(rows.map(row => row.id)).size !== rows.length) throw Error('同步响应不完整')
          return rows
        })
        cached = { uid, tag: batch.tag, text: JSON.stringify(batch) }
        port.slowPoll = pages.includes(null)
        return Promise.all(pages.map((rows, i) => rows === null
          ? port.selectSince(tables[i], uid, since) : { data: rows, error: null }))
      }
      if (error.code !== 'PGRST202' && error.code !== '42883') throw Object.assign(Error(error.message), error)
      unsupported = true
      cached = undefined
    }
    return Promise.all(tables.map(table => port.selectSince(table, uid, since)))
  }

  async function upsert(
    db: RdbClient, table: SyncTable, row: Record<string, unknown> | Array<Record<string, unknown>>,
    toPortError: (e: { message: string; code?: string } | null) => SyncPortError,
  ): Promise<SyncPortResult> {
    const r = await run('write', () => db.from(table).upsert(row, { onConflict: 'user_id,id' }))
    const error = toPortError(r.error)
    if (error) return { data: r.data, error }
    // #27: CloudBase rdb js-sdk 的 .upsert() 本身不返回受影响行、也不给 count
    //（真实 SDK 非 PostgREST 风格，见项目记忆），无法像 Supabase 那样从响应读行数。
    // 按 onConflict 复合主键 (user_id,id) 回查一次 head count：确认写入确实生效，
    // RLS 静默 0 行时回查 0 → count=0，syncPush 与 update 同口径判失败、不静默出队。
    // 后端限制：若云端已存在同 (user_id,id) 旧行且本次 UPDATE 被 RLS 静默拒绝，
    // 回查仍会命中旧行（count≥1）无法区分「写入成功」——此场景只能由服务端
    // RLS/触发器兜底，客户端无法可靠判定，记录于此。
    const rows = (Array.isArray(row) ? row : [row]) as Array<Record<string, unknown>>
    const userId = rows[0]?.user_id
    const ids = rows.map((x) => x.id).filter((id) => id != null)
    let count: number | null = null
    if (userId != null && ids.length > 0) {
      const c = await run('confirm', () => db
        .from(table)
        .select('*', { count: 'exact', head: true })
        .eq('user_id', userId)
        .in('id', ids))
      if (c.error) return { data: null, error: toPortError(c.error) }
      count = typeof c.count === 'number' ? c.count : null
      if (rows.length > 1 && count != null && count > 0 && count < rows.length) {
        // 仅部分命中时核对完整内容。只查 id 会把云端旧版本误当作已写入。
        const check = await run('confirm', () => db.from(table).select('*').eq('user_id', userId).in('id', ids))
        if (check.error) return { data: null, error: toPortError(check.error) }
        const confirmedIds: string[] = []
        if (Array.isArray(check.data)) {
          for (const remote of check.data) {
            const sent = rows.find(row => row.id === remote?.id)
            if (!sent || remote.user_id !== userId || typeof sent.id !== 'string') continue
            if (Object.keys(sent).every(k => Object.prototype.hasOwnProperty.call(remote, k) &&
              JSON.stringify(sent[k]) === JSON.stringify(remote[k]))) confirmedIds.push(sent.id)
          }
        }
        return { data: r.data, error: null, count, confirmedIds }
      }
    }
    return { data: r.data, error: null, count }
  }

  return { run, delta, upsert, snapshot: () => ({ active, limit, waiting: queue.length }) }
}
