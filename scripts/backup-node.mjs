import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

const hash = data => createHash('sha256').update(data).digest('hex')
const read = file => JSON.parse(readFileSync(file,'utf8'))
export const digestFile = file => hash(readFileSync(file))

export function publish(file, bytes) {
  const tmp = file + '.' + process.pid + '.tmp'
  writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600 })
  renameSync(tmp, file)
}

export function validBase(dir, day, base) {
  try {
    const receipt = read(join(dir,'checkpoint.json'))
    return receipt.day === day && receipt.base === base && receipt.key === digestFile(join(dir,'public.pem')) &&
      receipt.full === digestFile(join(dir,'db-' + day + '.ulbk'))
  } catch { return false }
}

export function checkFiles(dir, now = Date.now()) {
  const r = read(join(dir,'checkpoint.json'))
  const age = now - Date.parse(r.time)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(r.day) || !Number.isFinite(age) || age < -300000 || age > 45*60000 ||
    !Number.isFinite(Date.parse(r.day)) || now-Date.parse(r.day)>48*3600000) throw Error('快照或差量过期')
  if (!validBase(dir,r.day,r.base) || digestFile(join(dir,'delta-' + r.day + '.ulbk')) !== r.delta)
    throw Error('文件或公钥与回执不符')
  return r.day
}

export function heartbeat(query, node, day, drill = false) {
  if (!['primary','secondary'].includes(node) || !/^\d{4}-\d{2}-\d{2}$/.test(day)) throw Error('节点或日期无效')
  const fields = drill ? 'drill_at' : 'checkpoint_at,base_day'
  const values = drill ? 'now()' : "now(),'" + day + "'"
  const update = drill ? 'drill_at=now()' : 'checkpoint_at=now(),base_day=excluded.base_day'
  const sql = `INSERT INTO private.backup_node_health(node,${fields})
    SELECT '${node}',${values} WHERE '${day}'::date=(SELECT max(day) FROM public.db_backup)
    ON CONFLICT (node) DO UPDATE SET ${update} RETURNING 'ok'`
  if (query(sql, { heartbeat: true }) !== 'ok') throw Error('备份节点心跳未确认')
}

// 按首次成功登记的节点逐台检查，主机断电也能发现。
export const statusSql = `SELECT CASE WHEN EXISTS (SELECT FROM private.backup_node_health WHERE node='primary')
 AND NOT EXISTS (SELECT FROM private.backup_node_health WHERE checkpoint_at IS NULL
   OR checkpoint_at < now()-interval '60 minutes' OR drill_at IS NULL OR drill_at < now()-interval '8 days'
   OR base_day IS NULL OR base_day < (now() AT TIME ZONE 'Asia/Shanghai')::date-1)
 THEN 'NODE_OK' ELSE 'NODE_STALE' END AS status`
