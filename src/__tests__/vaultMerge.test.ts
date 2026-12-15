import { expect, it } from 'vitest'
import { generateVdek, openVaultItem, sealVaultItem, base64ToBytes } from '../lib/vaultCrypto.js'
import { mergeVault, type VaultRow } from '../lib/vaultMerge.js'
import type { AppData } from '../types.js'

const empty = { version: 0, rows: [] }
const dataset = (name?: string): AppData => ({
  categories: name ? [{ name, id: 'sensitive-id', icon: '', color: '', order: 1 }] : [],
  customAttributes: [], siblingGroups: [], bookmarks: [],
})
async function context() {
  const { key, kid, raw } = await generateVdek()
  raw.fill(0)
  return { uid: 'owner', epoch: crypto.randomUUID(), dk: { key, kid } }
}

it('逐条密文补齐，跨账号、跨代、挪行、改版本和伪造删除均拒绝', async () => {
  const ctx = await context()
  const a = { ...ctx, id: crypto.randomUUID(), rev: 1, deleted: false }
  const payload = await sealVaultItem(ctx.dk, a, dataset('私密'))
  expect(base64ToBytes(payload.ct).length % 256).toBe(16)
  expect(await openVaultItem(ctx.dk, a, payload)).toEqual(dataset('私密'))
  for (const patch of [{ uid: 'other' }, { epoch: 'other' }, { id: 'other' }, { rev: 2 }, { deleted: true }]) {
    await expect(openVaultItem(ctx.dk, { ...a, ...patch }, payload)).rejects.toThrow()
  }
})

it('双设备首次合并、离线冲突、显式选择、删除与防复活', async () => {
  const ctx = await context()
  const a = await mergeVault(ctx,dataset('私密'),empty,[],0)
  expect(JSON.stringify(a.changes)).not.toMatch(/sensitive-id|私密|categories/)
  const row = (change: typeof a.changes[number]): VaultRow => ({ ...change, rev: change.base_rev + 1 })
  const cloud = [row(a.changes[0])]
  const b = await mergeVault(ctx,dataset(),empty,cloud,1)
  expect(b.next).toEqual(dataset('私密'))
  expect(b.changes).toEqual([])
  const offline = dataset('离线')
  offline.categories[0].id = 'pending'
  const expired = await mergeVault({ ...ctx, writable: false }, offline, empty, cloud, 1)
  expect(expired.next.categories.map(c => c.name)).toEqual(['离线', '私密'])
  expect(expired.changes).toEqual([])
  expect(expired.deferred).toBe(true)
  const renewed = await mergeVault(ctx, expired.next, { version: 1, rows: expired.rows }, cloud, 1)
  expect(renewed.changes).toHaveLength(1)
  const base = { version: 1, rows: b.rows }
  const delta = { ...ctx, delta: true }
  const noChanges = await mergeVault(delta,b.next,base,[],1)
  expect(noChanges.next).toEqual(b.next)
  expect(noChanges.changes).toEqual([])
  const removed = await mergeVault(delta,dataset(),base,[],1)
  expect(removed.changes[0]).toMatchObject({id:cloud[0].id,deleted:true,base_rev:1})
  const updated = await mergeVault(ctx,dataset('A'),base,cloud,1)
  const changed = [row(updated.changes[0])]
  const conflict = await mergeVault(ctx,dataset('B'),base,changed,2)
  expect(conflict.conflict?.count).toBe(1)
  const choice = { token: conflict.conflict!.token, side: 'local' as const }
  const local = await mergeVault(ctx,dataset('B'),base,changed,2,choice)
  const unpaid = await mergeVault({ ...delta, writable:false },dataset('B'),base,changed,2,choice)
  const retry = await mergeVault(delta,unpaid.next,{version:2,rows:unpaid.rows},[],2)
  expect(retry.changes[0]).toMatchObject({id:cloud[0].id,base_rev:2})
  expect(local.changes[0].base_rev).toBe(2)
  expect((await mergeVault(ctx,dataset('B2'),base,changed,2,choice)).conflict).toBeTruthy()
  const deletion = await mergeVault(ctx,dataset(),base,cloud,1)
  const tombstone = [row(deletion.changes[0])]
  expect(tombstone[0].deleted).toBe(true)
  expect((await mergeVault(ctx,dataset('私密'),base,tombstone,2)).next).toEqual(dataset())
  const stale = await mergeVault(ctx,dataset('B'),base,tombstone,2)
  expect(stale.conflict).toBeTruthy()
  expect(stale.changes).toEqual([])
  const seen = await mergeVault(ctx,dataset(),base,tombstone,2)
  const restored = await mergeVault(ctx,dataset('B'),{ version: 2, rows: seen.rows },tombstone,2)
  expect(restored.conflict).toBeTruthy()
  expect(restored.changes).toEqual([])
  const blocked = await mergeVault(delta,dataset('B'),{version:2,rows:seen.rows},[],2)
  expect(blocked.conflict).toBeTruthy()
  const allowed = await mergeVault(delta,dataset('B'),{version:2,rows:seen.rows},[],2,{token:blocked.conflict!.token,side:'local'})
  expect(allowed.changes[0]).toMatchObject({id:cloud[0].id,undelete:true,base_rev:2})
  await expect(mergeVault(ctx,dataset(),base,[],2)).rejects.toThrow('missing')
})
