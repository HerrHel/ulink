/**
 * purgedIds.ts — 本机记下彻底删除过的条目。
 *
 * 云端对彻底删除过的 id 永远拒收，导入备份时这类条目必须换新 id，否则下次同步又从本机消失。
 */
import { safeGetItem, safeSetItem, safeJsonParse } from './storageSafe.js'

const KEY = 'lv_purged_ids'
const LIMIT = 20000
const pending = new Set<string>()

function read(): string[] {
  const v = safeJsonParse<unknown>(safeGetItem(KEY), [])
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []
}

function flush(): void {
  if (!pending.size) return
  const all = new Set([...read(), ...pending])
  pending.clear()
  safeSetItem(KEY, JSON.stringify([...all].slice(-LIMIT)))
}

/** key = `表名:id`。清空回收站会连续调用，攒到一起写一次 */
export function recordPurged(key: string): void {
  if (!pending.size) queueMicrotask(flush)
  pending.add(key)
}

export function readPurged(): Set<string> {
  return new Set([...read(), ...pending])
}
