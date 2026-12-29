import { PGlite } from '@electric-sql/pglite'
import { readFileSync, readdirSync } from 'node:fs'
import { ORDER } from './backup-tables.mjs'

// 唯一写入目标是新建的内存数据库。原文以 SQL 参数传入，避免 JS 读写大整数丢精度。
export async function drill(raw, delta) {
  const started = Date.now()
  let step = 'manifest'
  const db = new PGlite()
  try {
    const { tables, row_counts: counts } = JSON.parse(raw)
    if (!tables || !counts || [tables, counts].some(obj => Object.keys(obj).length !== ORDER.length)
      || ORDER.some(t => !Array.isArray(tables[t]) || tables[t].length !== counts[t])) throw Error()
    step = 'schema'
    const dir = new URL('../cloudbase/migrations/', import.meta.url)
    await db.exec(readFileSync(new URL('../cloudbase/tests/cloudbase-stub.sql', import.meta.url), 'utf8'))
    for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
      await db.exec(readFileSync(new URL(file, dir), 'utf8'))
    }
    await db.exec('BEGIN; CREATE TEMP TABLE snapshot (payload jsonb)')
    await db.query('INSERT INTO snapshot VALUES ($1::jsonb)', [raw])
    const changes = delta && JSON.parse(delta).parts
    if (delta) {
      step = 'checkpoint'
      const { replayCheckpoint } = await import('./checkpoint.mjs')
      await replayCheckpoint(db, raw, delta)
      const updated = (await db.query("SELECT payload->'row_counts' AS counts FROM snapshot")).rows[0]
      Object.assign(counts, updated.counts)
    }
    for (const t of ORDER) await db.exec(`ALTER TABLE public.${t} DISABLE TRIGGER USER`)
    for (const t of [...ORDER].reverse()) await db.exec(`DELETE FROM public.${t}`)
    for (const t of ORDER) {
      step = 'insert ' + t
      // populate_recordset 会悄悄丢弃未知列，提前检查以免误报恢复完整。
      const columns = await db.query(`SELECT attname FROM pg_attribute
        WHERE attrelid = 'public.${t}'::regclass AND attnum > 0 AND NOT attisdropped`)
      const names = new Set(columns.rows.map(r => r.attname))
      if (tables[t].some(row => Object.keys(row).some(key => !names.has(key))) ||
        (changes && changes[t]?.up.some(row => Object.keys(row).some(key => !names.has(key))))) throw Error()
      const rows = `jsonb_populate_recordset(NULL::public.${t}, (SELECT payload->'tables'->'${t}' FROM snapshot))`
      await db.exec(`INSERT INTO public.${t} OVERRIDING SYSTEM VALUE SELECT * FROM ${rows}`)
    }
    for (const t of ORDER) {
      step = 'verify ' + t
      await db.exec(`ALTER TABLE public.${t} ENABLE TRIGGER USER`)
      // 比较多重集，覆盖内容变动、重复行和漏行。先统一时间戳等类型的序列化格式。
      const result = await db.query(`WITH expected AS (
          SELECT to_jsonb(r) AS v FROM jsonb_populate_recordset(NULL::public.${t},
            (SELECT payload->'tables'->'${t}' FROM snapshot)) r
        ), actual AS (SELECT to_jsonb(r) AS v FROM public.${t} r)
        SELECT NOT EXISTS ((TABLE expected EXCEPT ALL TABLE actual)
          UNION ALL (TABLE actual EXCEPT ALL TABLE expected)) AS ok`)
      if (!result.rows[0].ok) throw Error()
    }
    step = 'commit'
    await db.exec('DROP TABLE snapshot; COMMIT')
    return { tables: ORDER.length, rows: Object.values(counts).reduce((a, b) => a + b, 0), ms: Date.now() - started }
  } catch (e) {
    // 不输出驱动错误中的用户数据或查询参数。
    throw new Error(`演练失败 ${step} ${/^[A-Z0-9]{5}$/.test(e.code) ? e.code : ''}`)
  } finally {
    await db.close()
  }
}
