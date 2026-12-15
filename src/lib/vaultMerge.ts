import { AppDataSchema } from '../schemas.js'
import type { AppData } from '../types.js'
import { openVaultItem, sealVaultItem, type VaultDataKey, type WrappedKey } from './vaultCrypto.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../config/constants.js'

const tables = ['categories', 'customAttributes', 'bookmarks', 'siblingGroups'] as const
type Table = typeof tables[number]
type Entity = AppData[Table][number]
type Entry = { table: Table; data: Entity }
export type VaultRow = { id: string; rev: number; deleted: boolean; payload: WrappedKey }
export type VaultBase = { version: number; rows: [string, number, string, string][] }
type Context = { uid: string; epoch: string; dk: VaultDataKey; writable?: boolean; delta?: boolean }

function keyOf(entry: Entry) {
  return JSON.stringify([entry.table, entry.data.id])
}

function index(data: AppData) {
  const entries = new Map<string, Entry>()
  for (const table of tables) {
    for (const item of data[table]) {
      const entry = { table, data: item }
      if (entries.has(keyOf(entry))) throw new Error('duplicate')
      entries.set(keyOf(entry), entry)
    }
  }
  return entries
}

// 属性顺序随 IDB 读取、Zod 解析而变，不应被当成离线修改。
function canonical(value: unknown): string {
  return JSON.stringify(value, (_, obj) => obj && typeof obj === 'object' && !Array.isArray(obj)
    ? Object.fromEntries(Object.keys(obj).sort().map(k => [k, obj[k]])) : obj)
}

async function digest(value: string) {
  const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))
  return Array.from(new Uint8Array(bytes), n => n.toString(16).padStart(2, '0')).join('')
}

// 基线仅保存于本机密文中。无基线时本地缺项绝不能解释为删除。
export async function mergeVault(ctx: Context, snapshot: AppData, base: VaultBase, remote: VaultRow[],
  version: number, choice?: { token: string; side: 'local' | 'cloud' }) {
  if (version < base.version) throw new Error('rollback')
  const local = index(snapshot)
  const previous = new Map(base.rows.map(([key, rev, hash, id]) => [key, { rev, hash, id }]))
  const cloud = new Map<string, { row: VaultRow; entry: Entry }>()
  for (const row of remote) {
    const entry = await openVaultItem(ctx.dk, { ...ctx, ...row }, row.payload) as Entry
    if (!tables.includes(entry?.table) || typeof entry.data?.id !== 'string') throw new Error('invalid')
    const key = keyOf(entry)
    const known = previous.get(key)
    if (cloud.has(key) || (known && (known.id !== row.id || row.rev < known.rev))) throw new Error('invalid')
    cloud.set(key, { row, entry })
  }
  if (!ctx.delta) for (const key of previous.keys()) if (!cloud.has(key)) throw new Error('missing')

  const token = choice ? await digest(canonical([ctx.epoch, version, snapshot])) : ''
  const side = choice?.token === token ? choice.side : undefined
  const next: AppData = { categories: [], customAttributes: [], bookmarks: [], siblingGroups: [] }
  const rows: VaultBase['rows'] = []
  const changes = []
  let conflicts = 0
  let deferred = false
  for (const key of new Set([...local.keys(), ...cloud.keys(), ...previous.keys()])) {
    const here = local.get(key)
    const there = cloud.get(key)
    const live = there && !there.row.deleted ? there.entry : undefined
    const old = previous.get(key)
    const hash = here ? await digest(canonical(here)) : ''
    if (ctx.delta && old && !there) {
      // 云端自基线未变，仅需对比本机摘要。已知墓碑仍需显式确认复活。
      if (here) (next[here.table] as Entity[]).push(here.data)
      if (hash === old.hash || (here && ctx.writable === false)) {
        if (hash !== old.hash) deferred = true
        rows.push([key, old.rev, old.hash, old.id])
        continue
      }
      if (!old.hash && side !== 'local') {
        if (!side) conflicts++
        else if (here) next[here.table].pop()
        rows.push([key, old.rev, old.hash, old.id])
        continue
      }
      const [table, entityId] = JSON.parse(key)
      const payload = await sealVaultItem(ctx.dk, { ...ctx, id: old.id, rev: old.rev + 1, deleted: !here },
        here ?? { table, data: { id: entityId } })
      changes.push({ id: old.id, base_rev: old.rev, deleted: !here, payload, undelete: !old.hash })
      rows.push([key, old.rev + 1, hash, old.id])
      continue
    }
    const same = canonical(here) === canonical(live)
    const localChanged = hash !== (old?.hash ?? '')
    const cloudChanged = there && there.row.rev !== old?.rev
    const system = here?.table === 'categories' && [CAT_ALL, CAT_UNCATEGORIZED].includes(here.data.id)
    // 即使已见过墓碑，旧导入或撤销也不能自动复活记录。
    const conflict = !same && localChanged && (cloudChanged || there?.row.deleted) && !system
    if (conflict) conflicts++
    const send = !same && localChanged && (conflict ? side === 'local' : !cloudChanged && !there?.row.deleted)
    const result = send ? here : live
    let rev = there?.row.rev ?? 0
    // 过期后仍可合并其他云端记录。保留尚未上传的本机修改和旧基线，续费后重试。
    if (send && here && ctx.writable === false) {
      deferred = true
      ;(next[here.table] as Entity[]).push(here.data)
      // 明确选择本机版本后，保留云端当前行号和版本，避免续费时误建重复行。
      if (there) rows.push([key, there.row.rev, live ? await digest(canonical(live)) : '', there.row.id])
      continue
    }
    const id = there?.row.id ?? crypto.randomUUID()
    if (send) {
      const deleted = !here
      const value = here ?? { table: there!.entry.table, data: { id: there!.entry.data.id } }
      const payload = await sealVaultItem(ctx.dk, { ...ctx, id, rev: rev + 1, deleted }, value)
      changes.push({ id, base_rev: rev++, deleted, payload, undelete: !!there?.row.deleted })
    }
    if (result) (next[result.table] as Entity[]).push(result.data)
    rows.push([key, rev, result === here ? hash : result ? await digest(canonical(result)) : '', id])
  }
  if (!AppDataSchema.safeParse(next).success) throw new Error('invalid')
  const conflict = conflicts && !side
    ? { token: token || await digest(canonical([ctx.epoch, version, snapshot])), count: conflicts } : null
  return { next, rows, changes, deferred, conflict }
}
