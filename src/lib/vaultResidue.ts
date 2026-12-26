/**
 * vaultResidue.ts — 清理旧版本以明文留在本机的私密内容（进入私密空间后在后台执行）
 *
 * 旧版本在私密空间里编辑、问 AI 时，版本历史、对话与 AI 学到的内容会明文写进 localStorage。
 * 能还给用户的（历史、对话）换成密文保留；只是缓存、能重新生成的直接删掉。
 */
import type { Bookmark, SiblingGroup } from '../types.js'
import { safeGetItem, safeRemoveItem, safeSetItem, safeJsonParse } from './storageSafe.js'
import { localHistoryKey } from '../stores/storage.js'
import { getVaultKeyForPersist } from './vaultKeyRing.js'
import { encryptSnapshot } from './vaultCrypto.js'
import { openVaultSessions } from './ai/chatSessions.js'
import { forgetCorrections } from './ai/habitProfile.js'

export const K_RESIDUE_DONE = 'lv_vault_residue_v1'
const HISTORY_KEY = 'lv_deadLinkHistory'
/** 由书签内容推导、分不清来自哪个空间的缓存：删掉后会自动重建 */
const DERIVED = ['lv_ai_graph_v1', 'lv_ai_ambient_v1', 'lv_ai_query_expand_v1', 'lv_ai_note_suggestions']

export async function cleanVaultResidue(bookmarks: Bookmark[], groups: SiblingGroup[]): Promise<void> {
  const ids = [...bookmarks, ...groups].map(x => x.id)
  await sealPlainHistory(ids)
  await openVaultSessions()
  if (safeGetItem(K_RESIDUE_DONE)) return
  for (const k of DERIVED) safeRemoveItem(k)
  forgetCorrections(new Set(bookmarks.flatMap(b => [b.title, b.notes]).filter(Boolean)))
  const checks = safeJsonParse<Record<string, unknown> | null>(safeGetItem(HISTORY_KEY), null)
  if (checks) {
    for (const id of ids) delete checks[id]
    safeSetItem(HISTORY_KEY, JSON.stringify(checks))
  }
  safeSetItem(K_RESIDUE_DONE, '1')
}

/** 旧版本留下的明文历史就地换成密文 */
async function sealPlainHistory(itemIds: string[]): Promise<void> {
  const dk = getVaultKeyForPersist()
  if (!dk) return
  for (const id of itemIds) {
    const key = localHistoryKey(id)
    const raw = safeGetItem(key)
    const list = safeJsonParse<unknown>(raw, null)
    if (!Array.isArray(list)) continue
    const env = JSON.stringify(await encryptSnapshot(dk, list))
    if (safeGetItem(key) === raw) safeSetItem(key, env)
  }
}
