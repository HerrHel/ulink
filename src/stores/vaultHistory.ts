/**
 * vaultHistory.ts — 私密空间条目的本机版本历史
 *
 * 与主页共用 `lv_hist:<id>` 键（随账号换仓、删除条目时一并清掉），但内容是数据密钥加密的信封。
 */
import { localHistoryKey, type LocalHistoryVersion } from './storage.js'
import { safeGetItem, safeSetItem, safeJsonParse } from '../lib/storageSafe.js'
import { getVaultKeyForPersist } from '../lib/vaultKeyRing.js'
import { decryptSnapshot, encryptSnapshot, isVaultEnvelope, type VaultEnvelope, type VaultDataKey } from '../lib/vaultCrypto.js'

let chain: Promise<unknown> = Promise.resolve()

/** prev：换过钥匙后打不开的旧历史原样留着（最多 2 份），钥匙对得上时并回来 */
type Stored = VaultEnvelope & { prev?: VaultEnvelope[] }
const PREV_MAX = 2

async function open(dk: VaultDataKey, env: unknown): Promise<LocalHistoryVersion[] | null> {
  if (!isVaultEnvelope(env)) return null
  try {
    const list = await decryptSnapshot(dk, env)
    return Array.isArray(list) ? list as LocalHistoryVersion[] : null
  } catch { return null }
}

/** 读取；没有、锁定或打不开时返回空 */
export async function readVaultHistory(itemId: string): Promise<LocalHistoryVersion[]> {
  const dk = getVaultKeyForPersist()
  const raw = safeJsonParse<unknown>(safeGetItem(localHistoryKey(itemId)), null)
  if (Array.isArray(raw)) return raw as LocalHistoryVersion[]
  if (!dk || !isVaultEnvelope(raw)) return []
  const out = await open(dk, raw) || []
  for (const env of (raw as Stored).prev || []) out.push(...await open(dk, env) || [])
  return out
}

/** 追加一版（排队执行，前后两次不会互相覆盖） */
export function appendVaultHistory(itemId: string, version: LocalHistoryVersion, max: number): Promise<unknown> {
  const dk = getVaultKeyForPersist()
  if (!dk) return Promise.resolve()
  chain = chain.then(async () => {
    const raw = safeJsonParse<unknown>(safeGetItem(localHistoryKey(itemId)), null)
    const list: LocalHistoryVersion[] = Array.isArray(raw) ? raw as LocalHistoryVersion[] : []
    const prev: VaultEnvelope[] = []
    if (isVaultEnvelope(raw)) {
      const { prev: older = [], ...head } = raw as Stored
      for (const env of [head, ...older]) {
        const opened = await open(dk, env)
        if (opened) list.push(...opened)
        else prev.push(env)
      }
    }
    const next: Stored = await encryptSnapshot(dk, [version, ...list].slice(0, max))
    if (prev.length) next.prev = prev.slice(0, PREV_MAX)
    safeSetItem(localHistoryKey(itemId), JSON.stringify(next))
  }).catch(() => { console.warn('[vault] 版本历史保存失败') })
  return chain
}
