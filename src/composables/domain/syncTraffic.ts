// 每个 CloudBase 端口一条队列。只调整尚未发送的不同请求，不重试已经发出的写入。
const priority = { confirm: 0, write: 1, pull: 2, inventory: 3 }
type Kind = keyof typeof priority
type Ticket = { kind: Kind; at: number; start: () => void; reject: (e: Error) => void }

export function isBusy(error: unknown): boolean {
  if (!error) return false
  const e = error as { code?: string; message?: string; status?: number }
  return /\b(?:429|503)\b|too many requests|rate[_ -]?limit(?:ed| exceeded)?\b|service unavailable|限流|请求过于频繁/i
    .test(`${e.status ?? ''} ${e.code ?? ''} ${e.message ?? error}`)
}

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
  return { run, snapshot: () => ({ active, limit, waiting: queue.length }) }
}
