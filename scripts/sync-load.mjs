import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'

// Only reached via pg-stress's fresh embedded instance. No user-supplied URLs or SQL.
export async function runSyncLoad({ pool, asRole, record, pct, ddl }) {
  const seconds = Number(process.env.LV_LOAD_SECONDS ?? 900)
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 172800 || !globalThis.gc) throw Error('Invalid duration or missing --expose-gc')
  const sql = 'SELECT * FROM bookmarks WHERE user_id=$1 AND updated_at>$2 ORDER BY updated_at,id LIMIT 1000'
  const run = async (uid, statement, params) => {
    const r = await asRole(pool, 'authenticated', statement, params, uid)
    if (r.code) throw Error(r.code + ' ' + r.message)
    return r
  }
  // Set up historical timestamps in the isolated fixture only. Writes below use normal triggers and RLS.
  await pool.query(`BEGIN; ALTER TABLE bookmarks DISABLE TRIGGER USER;
    INSERT INTO bookmarks(id,user_id,title,url,updated_at)
    SELECT 'hot-'||n,'hot','note-'||n,'https://example.invalid/'||n,
      timestamptz '2025-01-01 00:00:00Z'+n*interval '1 second' FROM generate_series(1,100000) n;
    INSERT INTO bookmarks(id,user_id,title,url)
    SELECT 'sample-'||n,'u-'||n,'original','https://example.invalid/'||n FROM generate_series(1,10000) n;
    ALTER TABLE bookmarks ENABLE TRIGGER USER; COMMIT; ANALYZE bookmarks`)
  const cursor = new Date(Date.UTC(2025,0,1)+99900*1000).toISOString()
  const plans = []
  async function profile(label) {
    const times = []
    let plan
    for (let i=0;i<10;i++) {
      const r = await run('hot','EXPLAIN (ANALYZE,BUFFERS,FORMAT JSON) '+sql,['hot',cursor])
      const result = r.rows[0]['QUERY PLAN'][0]
      plan = result.Plan
      if (i>0) times.push(result['Execution Time'])
    }
    const { rows } = await run('hot',sql,['hot',cursor])
    const facts = { p50: pct(times,50), p95:pct(times,95), returned:rows.length,
      buffers:plan['Shared Hit Blocks']+plan['Shared Read Blocks'], sort:JSON.stringify(plan).includes('"Sort"'),
      index:JSON.stringify(plan).includes('bookmarks_pull_cursor') }
    plans.push(facts)
    record(label, rows.length===100 && rows.every((r,i)=>r.id==='hot-'+(99901+i)),facts)
  }
  async function batch(width,label) {
    const start = performance.now(), samples = []
    const uid='writer-'+label
    for(let i=0;i<4000;i+=width) {
      const values = Array.from({length:width},(_,k)=>uid+'-'+(i+k))
      const r = await run(uid,`INSERT INTO bookmarks(user_id,id,title,url)
        SELECT $1,x,x,'https://example.invalid/'||x FROM unnest($2::text[]) x
        ON CONFLICT(user_id,id) DO UPDATE SET title=excluded.title RETURNING id`,[uid,values])
      if (r.rows.length!==width) throw Error('short write')
      const check = await run(uid,'SELECT count(*)::int AS n FROM bookmarks WHERE user_id=$1 AND id=ANY($2::text[])',[uid,values])
      if (check.rows[0].n!==width) throw Error('readback mismatch')
      samples.push(r.ms+check.ms)
    }
    record('batch '+label,true,{width,rows:4000,roundTrips:samples.length*2,
      rowsPerSecond:Math.round(4000000/(performance.now()-start)),p95:pct(samples,95)})
  }
  await profile('before')
  await batch(5,'before')
  await pool.query(ddl)
  await pool.query('ANALYZE bookmarks')
  await profile('after')
  record('cursor plan',plans[1].index && !plans[1].sort && plans[1].buffers<plans[0].buffers,{})
  await batch(5,'after')
  await batch(20,'larger')
  if(!seconds) return
  // Each client owns a disjoint set of 400 identities. A full cycle rotates the write subset.
  const endurance = seconds > 3600
  const width = 24
  const counts = new Uint32Array(10000)
  const samples = []
  const hist = new Uint32Array(2001) // bounded latency histogram, last bucket includes slower requests
  const lag=monitorEventLoopDelay({resolution:20})
  lag.enable()
  const start = performance.now()
  let activeMs = 0, last = start, gaps = 0, lastOps = 0
  const stats = () => ({ read: 0, write: 0, slowRead: 0, slowWrite: 0, maxMs: 0 })
  let window = stats()
  const tick = () => {
    const now = performance.now()
    if (now - last <= 5000 && ops > lastOps) activeMs += now - last
    else gaps++
    last = now
    lastOps = ops
  }
  let ops=0, writes=0, stop=false
  const worker=async lane=>{
    let i=0
    while (!stop && activeMs < seconds * 1000) {
      // Sustain ~1k/s on a desktop, then run without pacing for 10s every 5min.
      if (endurance && activeMs % 300000 >= 10000) await delay(22)
      const n = lane + (i % 400) * width + 1
      const uid = 'u-' + n, id = 'sample-' + n
      const write = (Math.floor(i / 400) + i + lane) % 10 === 0
      const t=performance.now()
      const r=await run(uid,write
        ? 'UPDATE bookmarks SET use_count=use_count+1 WHERE user_id=$1 AND id=$2 RETURNING id,user_id,use_count'
        : 'SELECT id,user_id,use_count FROM bookmarks WHERE user_id=$1 ORDER BY updated_at,id LIMIT 1000',
      write?[uid,id]:[uid])
      if(write){counts[n]++;writes++}
      if(r.rows.length!==1 || r.rows[0].user_id!==uid || r.rows[0].id!==id || r.rows[0].use_count!==counts[n]) throw Error('read/write mismatch')
      const ms = Math.ceil(performance.now() - t)
      window[write ? 'write' : 'read']++
      if (ms >= 100) window[write ? 'slowWrite' : 'slowRead']++
      window.maxMs = Math.max(window.maxMs, ms)
      hist[Math.min(2000, ms)]++
      ops++;i++
    }
  }
  const sample=()=>{
    globalThis.gc()
    const m=process.memoryUsage()
    const point={activeMs,gaps,...window,s:Math.round((performance.now()-start)/1000),ops,writes,
      heapMiB:Math.round(m.heapUsed/1048576*10)/10,rssMiB:Math.round(m.rss/1048576),
      externalMiB:Math.round(m.external/1048576),connections:pool.totalCount,waiting:pool.waitingCount,
      loopP99ms:Math.round(lag.percentile(99)/1e6)}
    window = stats()
    samples.push(point)
    console.log(JSON.stringify(point))
    lag.reset()
  }
  const clock = setInterval(tick, 1000)
  const timer = setInterval(sample, endurance ? 60000 : 30000)
  try { await Promise.all(Array.from({length:width},(_,i)=>worker(i))) }
  finally { stop=true;clearInterval(clock);clearInterval(timer);lag.disable() }
  const elapsed=performance.now()-start
  const result=await pool.query("SELECT sum(use_count)::bigint AS n FROM bookmarks WHERE user_id LIKE 'u-%'")
  await delay(100)
  sample()
  const quantile=p=>{let acc=0;return hist.findIndex(n=>(acc+=n)>=ops*p)}
  const warm=samples.filter(p=>p.s>=90)
  const drift=warm.length>=6 ? pct(warm.slice(-3).map(p=>p.heapMiB),50)-pct(warm.slice(0,3).map(p=>p.heapMiB),50) : null
  record('soak',ops>0 && writes>0 && Number(result.rows[0].n)===writes && activeMs >= seconds * 1000 && pool.waitingCount===0 &&
    pool.idleCount===pool.totalCount && (drift==null || drift<16),{
    activeMs,gaps,ops,writes,tps:Math.round(ops*1000/elapsed),p95:quantile(.95),p99:quantile(.99),over2s:hist[2000],
    retainedHeapDeltaMiB: drift, idle: pool.idleCount, waiting: pool.waitingCount, samples,
  })
}
