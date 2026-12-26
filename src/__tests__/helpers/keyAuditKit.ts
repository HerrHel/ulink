/**
 * keyAuditKit.ts — 主密码 / 私密空间审查用的共用夹具（全部假数据）
 *
 * - 内存云端：user_security 单行 + 四张业务表，可注入「查询失败 / 写入失败」
 * - 设备切换：同一进程内换 localStorage 与 Pinia，模拟另一台设备
 */
import { createPinia, setActivePinia } from 'pinia'
import { useAuthStore } from '../../stores/auth.js'
import { useDataStore } from '../../stores/data.js'
import { encrypt, decryptForDisplay } from '../../crypto.js'
import { openMasterKey, type MasterCanary } from '../../lib/masterKey.js'
import { cloud, type Row } from './keyAuditCloud.js'
import type { SyncRemotePort } from '../../composables/domain/syncRemotePort.js'

export { cloud }

export const USER = 'u-key-audit'
export const PW_OLD = 'fake-old-pass-1'
export const PW_NEW = 'fake-new-pass-2'

const write = (t: string, id: string, patch: Record<string, unknown>) =>
  cloud.tables[t].set(id, { ...cloud.tables[t].get(id), ...structuredClone(patch), id, updated_at: new Date().toISOString() })

export const port: SyncRemotePort = {
  async upsert(t, r) {
    const rows = (Array.isArray(r) ? r : [r]) as Row[]
    for (const x of rows) write(t, x.id, x)
    return { data: null, error: null, count: rows.length }
  },
  async update(t, id, _u, patch) {
    if (!cloud.tables[t].has(id)) return { data: null, error: null, count: 0 }
    write(t, id, patch)
    return { data: null, error: null, count: 1 }
  },
  async delete(t, id) { cloud.tables[t].delete(id); return { data: null, error: null } },
  async selectSince(t, _u, since) {
    return { data: [...cloud.tables[t].values()].filter(r => Date.parse(String(r.updated_at)) > since).map(r => ({ ...r })), error: null }
  },
  async selectSoftDeleted() { return { data: [], error: null } },
  async selectAllIds(t) { return { data: [...cloud.tables[t].keys()].map(id => ({ id })), error: null } },
  async selectGraveyardIds() { return { data: [], error: null } },
}

/** 换成一台新设备：清 localStorage、换 Pinia；canary 为该设备本地已有的校验数据 */
export function freshDevice(opts: { canary?: unknown; user?: boolean } = {}) {
  setActivePinia(createPinia())
  localStorage.clear()
  if (opts.canary) localStorage.setItem('lv_e2e_canary', JSON.stringify(opts.canary))
  if (opts.user !== false) (useAuthStore() as unknown as { user: unknown }).user = { id: USER, email: 'a@example.com' }
  return useDataStore()
}

export const localCanary = () => JSON.parse(localStorage.getItem('lv_e2e_canary') || 'null') as Record<string, unknown> | null

export const bookmark = (id: string, extra: Record<string, unknown> = {}) => ({
  id, title: `t-${id}`, url: `https://${id}.example`, username: '', password: '', notes: '', icon: '',
  categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false,
  createdAt: 1000, updatedAt: 1000, ...extra,
})

export async function sealed(plain: string, key: CryptoKey) {
  const [salt, iv, data] = (await encrypt(plain, key)).split('.')
  return { encrypted: true as const, salt, iv, data }
}

/** 按「只记得密码、手里有这份校验数据」的用户视角解密（含钥匙串，与应用解锁一致） */
export async function openWith(password: string, canary: Record<string, unknown>, pw: unknown): Promise<string> {
  const key = await openMasterKey(password, canary as unknown as MasterCanary)
  if (!key) return ''
  const text = typeof pw === 'string' ? pw : (() => { const p = pw as Record<string, string>; return `${p.salt}.${p.iv}.${p.data}` })()
  return decryptForDisplay(text, key)
}

export function put(ds: ReturnType<typeof useDataStore>, list: unknown[]) {
  ds.bookmarks = list as never
  ds.siblingGroups = []; ds.categories = []; ds.customAttributes = []
  ds._syncMaps()
  ds.drainDirtyIds(); ds.drainNewIds(); ds.drainDeletedIds(); ds.drainChangedFields()
}
