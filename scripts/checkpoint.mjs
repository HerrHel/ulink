import { createHash } from 'node:crypto'

// 日内差量只依赖一份日备份，不依赖上次运行。用整行比较覆盖删除、迟提交与未刷新时间戳的修改。
const tables = ['bookmarks','categories','sibling_groups','custom_attributes','deleted_item_graveyard',
  'user_security','vault_sync','vault_items','group_share_keys']
const key = r => `jsonb_build_array(${r}->'user_id',${r}->'id',${r}->'table_name',${r}->'item_id',${r}->'group_id',${r}->'share_key')`
const fingerprint = "md5(coalesce(jsonb_agg(v ORDER BY v::text COLLATE \"C\"),'[]')::text)"

export function checkpointSql(day) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw Error('无效快照日期')
  // 单语句一致性视图。以版本化清单生成关系名，不接受文件中的 SQL 标识符。
  return `WITH base AS MATERIALIZED (SELECT payload FROM public.db_backup WHERE day='${day}'),
  live AS MATERIALIZED (${tables.map(t => `SELECT '${t}' AS t,to_jsonb(x) AS v FROM public.${t} x`).join(' UNION ALL ')}),
  old AS MATERIALIZED (SELECT t,v FROM base,unnest(ARRAY[${tables.map(t => "'"+t+"'").join(',')}]) t,
    LATERAL jsonb_array_elements(payload->'tables'->t) v),
  diff AS (SELECT t,v FROM live EXCEPT SELECT t,v FROM old),
  gone AS (SELECT t,${key('v')} AS k FROM old EXCEPT SELECT t,${key('v')} FROM live)
  SELECT jsonb_build_object('base',md5(payload::text),'day','${day}','time',now(),
    'parts',(SELECT jsonb_object_agg(name,jsonb_build_object(
      'up',coalesce((SELECT jsonb_agg(v) FROM diff WHERE t=name),'[]'),
      'del',coalesce((SELECT jsonb_agg(k) FROM gone WHERE t=name),'[]'),
      'check',(SELECT ${fingerprint} FROM live WHERE t=name)))
      FROM unnest(ARRAY[${tables.map(t => "'"+t+"'").join(',')}]) name))::text FROM base`
}

// 仅在本机内存库的 snapshot 临时表重构。保留 jsonb 整数精度，禁止将日内局部数据当成整库导入。
export async function replayCheckpoint(db, raw, delta) {
  const { base, parts } = JSON.parse(delta)
  if (createHash('md5').update(raw).digest('hex') !== base || Object.keys(parts).length !== tables.length)
    throw Error('基线不匹配')
  await db.exec('CREATE TEMP TABLE changes (d jsonb) ON COMMIT DROP')
  await db.query('INSERT INTO changes VALUES ($1::jsonb)', [delta])
  for (const t of tables) {
    if (!Array.isArray(parts[t]?.up) || !Array.isArray(parts[t]?.del)) throw Error('差量清单不完整')
    const result = await db.query(`WITH p AS (SELECT d->'parts'->'${t}' AS j FROM changes),
      additions AS (SELECT v FROM p,jsonb_array_elements(j->'up') v),
      removed AS (SELECT k FROM p,jsonb_array_elements(j->'del') k UNION SELECT ${key('v')} FROM additions),
      final_rows AS (SELECT v FROM snapshot,jsonb_array_elements(payload->'tables'->'${t}') v
        WHERE ${key('v')} NOT IN (SELECT k FROM removed) UNION ALL SELECT v FROM additions),
      checked AS (SELECT ${fingerprint} AS hash,coalesce(jsonb_agg(v),'[]') AS rows FROM final_rows)
      UPDATE snapshot SET payload=jsonb_set(jsonb_set(payload,'{tables,${t}}',rows),
        '{row_counts,${t}}',to_jsonb(jsonb_array_length(rows))) FROM checked
      WHERE hash=(SELECT j->>'check' FROM p) RETURNING jsonb_array_length(rows) AS n`)
    if (!result.rows.length) throw Error('差量内容不一致')
  }
}
