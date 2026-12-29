import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { publish } from './backup-node.mjs'

// 不取 SQL 文本和客户端标识。pg_stat_activity 只能观察采样时仍在运行的慢事务中的查询。
export const observationSql = `SELECT json_build_object(
  'activeSlow',(SELECT count(*) FROM pg_stat_activity WHERE datname=current_database()
      AND pid<>pg_backend_pid() AND state='active' AND now()-query_start>=interval '1 second'),
  'tables',(SELECT json_object_agg(relname,json_build_array(seq_tup_read,idx_scan,n_tup_upd,n_tup_hot_upd,n_dead_tup))
    FROM pg_stat_user_tables WHERE schemaname='public' AND relname IN
    ('bookmarks','sibling_groups','categories','custom_attributes')),
  'deadlocks',deadlocks,'tempBytes',temp_bytes,'reset',stats_reset
) ::text FROM pg_stat_database WHERE datname=current_database()`

export function compareCounters(prev, now) {
  if (!prev || prev.reset !== now.reset) return {}
  const delta = {}
  for (const [name, counters] of Object.entries(now.tables)) {
    const prior = prev.tables[name]
    if (!prior) continue
    const diff = counters.slice(0,4).map((v,i) => v - prior[i])
    if (diff.some(v => !Number.isSafeInteger(v) || v < 0)) continue
    const [scanned, indexScans, updates, hot] = diff
    delta[name] = { scanned, indexScans, updates, nonHot: Math.max(0, updates - hot) }
  }
  return delta
}

export function observeSync(dir, query, checkpointMs, log) {
  const file = join(dir, 'sync-observations.json')
  const records = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
  const at = Date.now()
  const recent = records.filter(r => r.at > at - 30 * 86400000).slice(-2879)
  const prev = recent.findLast(r => r.db)
  const point = { at, checkpointMs }
  if (!prev || at - prev.at >= 3600000) {
    const db = JSON.parse(query(observationSql, { observe: true }))
    if (!db?.tables || Object.keys(db.tables).length !== 4) throw Error('missing statistics')
    point.db = db
    point.delta = compareCounters(prev?.db, db)
    if (db.activeSlow > 0 || (prev && db.deadlocks > prev.db.deadlocks)) log('数据库存在慢查询或新增死锁，请查看同步统计')
  }
  publish(file, JSON.stringify([...recent, point]))
  if (checkpointMs >= 1000) log('差量查询耗时 ' + checkpointMs + ' ms')
}
