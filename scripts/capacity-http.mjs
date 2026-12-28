import { createServer, connect } from 'node:http2'
import { once } from 'node:events'
import { performance } from 'node:perf_hooks'
import { randomBytes } from 'node:crypto'

// Only loopback. One synthetic identity per stream. Hold the first response until every request has arrived.
export async function httpBurst(total, width, handle) {
  const secret = randomBytes(24).toString('hex')
  const pending = [], sessions = [], peers = new Set(), latencies = [], queue = [], service = []
  const seen = new Set()
  let next = 0, completed = 0, started, barrier, received = 0
  let finish, fail
  const done = new Promise((resolve, reject) => { finish = resolve; fail = reject })
  const server = createServer({ settings: { maxConcurrentStreams: 500 } })
  server.on('session', peer => {
    peers.add(peer)
    peer.once('close', () => peers.delete(peer))
    peer.on('error', fail)
  })
  async function worker() {
    while (next < total) {
      const { stream, n } = pending[next++]
      queue.push(performance.now() - barrier)
      const r = await handle(n)
      service.push(r.ms)
      if (r.code || r.rows.length !== 1) throw Error(r.code || 'invalid response')
      stream.respond({ ':status': 200 })
      stream.end(JSON.stringify(r.rows[0]))
    }
  }
  server.on('stream', (stream, headers) => {
    stream.on('error', fail)
    const n = Number(headers[':path'].slice(1))
    if (headers.authorization !== secret || !Number.isInteger(n) || n < 1 || n > total || seen.has(n)) {
      stream.respond({ ':status': 403 })
      stream.end()
      return
    }
    seen.add(n)
    pending.push({ stream, n })
    if (pending.length === total) {
      barrier = performance.now()
      console.log('HTTP/2 simultaneous streams', pending.length)
      Promise.all(Array.from({ length: width }, worker)).catch(fail)
    }
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const timer = setTimeout(() => fail(Error('HTTP burst timeout ' + pending.length + '/' + completed)), 240000)
  try {
    const origin = 'http://127.0.0.1:' + server.address().port
    const ready = []
    for (let i = 0; i < Math.ceil(total/500); i++) {
      const session = connect(origin)
      sessions.push(session)
      session.on('error', fail)
      ready.push(once(session,'remoteSettings'))
    }
    await Promise.all(ready)
    started = performance.now()
    for (let n = 1; n <= total; n++) {
      const req = sessions[(n-1)%sessions.length].request({ ':path': '/' + n, authorization: secret })
      req.setEncoding('utf8')
      let body = ''
      req.on('error', fail)
      req.on('data', data => { body += data })
      req.on('end', () => {
        try {
          const row = JSON.parse(body)
          if (row.user_id !== 'vu-' + n || row.id !== 'bookmark-' + n || row.title !== (n%10 ? 'case-' + n : 'http-' + total))
            throw Error('response mismatch')
          received += body.length
          latencies.push(performance.now() - started)
          if (++completed === total) finish()
        } catch (e) { fail(e) }
      })
      req.end()
    }
    await done
    return { latencies, queue, service, received, sessions: sessions.length,
      barrierMs: Math.round(barrier-started), elapsedMs: Math.round(performance.now()-started) }
  } finally {
    clearTimeout(timer)
    for (const session of [...sessions,...peers]) session.destroy()
    server.close()
  }
}
