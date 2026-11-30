/**
 * syncRemotePort — 远端同步 IO 端口端口层契约测试
 *
 * 两层锁行为：
 * 1) createMemorySyncPort（测试基建自身逻辑）——record 收集 / error 透传 / updateCount 默认 vs 0 / 各 select 默认空 vs 配置取 / error 短路
 *    基建逻辑错误会让所有依赖它的 sync 测假绿，独立锁住其行为契约
 * 2) getSyncRemotePort / setSyncRemotePort ——_injected ?? _default 注入回退
 * （原第 3 层 createSupabaseSyncPort 的 error/count 映射契约随 Supabase 退役 P3-c 删除；生产 CloudBase 端口
 *  的同等契约——含「update 必须透传 count，否则 syncPush 误判成功永久出队」——见 syncRemotePort.cloudbase.test.ts。）
 */
import { describe, it, expect, afterEach, vi } from 'vitest'
import type { SyncRemotePort, SyncPortError } from '../../composables/domain/syncRemotePort.js'

import {
  createMemorySyncPort,
  getSyncRemotePort,
  setSyncRemotePort,
} from '../../composables/domain/syncRemotePort.js'

// ── 1. createMemorySyncPort（测试基建行为契约）──
describe('createMemorySyncPort — 测试基建 record 收集与 error 透传契约', () => {
  it('upsert 无 error → 收集 {table,row} + data null + error null', async () => {
    const port = createMemorySyncPort()
    const r = await port.upsert('bookmarks', { id: 'b1', x: 1 })
    expect(r.data).toBeNull()
    expect(r.error).toBeNull()
    expect(port.upserts).toEqual([{ table: 'bookmarks', row: { id: 'b1', x: 1 } }])
  })

  it('upsertError 注入 → 不收集 + error 透传（含 code）', async () => {
    const err: SyncPortError = { message: 'duplicate', code: '23505' }
    const port = createMemorySyncPort({ upsertError: () => err })
    const r = await port.upsert('categories', { id: 'c1' })
    expect(r.error).toEqual(err)
    expect(port.upserts).toHaveLength(0)
  })

  it('upsertError 返回 null → 仍收集（null = 无错误）', async () => {
    const port = createMemorySyncPort({ upsertError: () => null })
    await port.upsert('bookmarks', { id: 'b1' })
    expect(port.upserts).toHaveLength(1)
  })

  it('update 默认 count=1（命中）+ 收集 patch', async () => {
    const port = createMemorySyncPort()
    const r = await port.update('bookmarks', 'b1', 'u1', { title: 't' })
    expect(r.count).toBe(1)
    expect(r.error).toBeNull()
    expect(port.updates).toEqual([{ table: 'bookmarks', id: 'b1', patch: { title: 't' } }])
  })

  it('updateCount()=0 → count=0（模拟无匹配 update，远端行已删）', async () => {
    const port = createMemorySyncPort({ updateCount: () => 0 })
    const r = await port.update('bookmarks', 'b1', 'u1', {})
    expect(r.count).toBe(0)
    expect(port.updates).toHaveLength(1) // 仍记录（record 与 count 解耦）
  })

  it('updateError → 不收集 + error 透传 + count 随 updateCount(默认1)', async () => {
    const port = createMemorySyncPort({ updateError: () => ({ message: 'rls denied' }) })
    const r = await port.update('bookmarks', 'b1', 'u1', {})
    expect(r.error).toEqual({ message: 'rls denied' })
    expect(r.count).toBe(1)
    expect(port.updates).toHaveLength(0)
  })

  it('updateError + updateCount()=0 → error 透传 + count=0', async () => {
    const port = createMemorySyncPort({ updateError: () => ({ message: 'x' }), updateCount: () => 0 })
    const r = await port.update('bookmarks', 'b1', 'u1', {})
    expect(r.error).toEqual({ message: 'x' })
    expect(r.count).toBe(0)
  })

  it('delete 无 error → 收集 {table,id} + data null', async () => {
    const port = createMemorySyncPort()
    const r = await port.delete('bookmarks', 'b1', 'u1')
    expect(r.data).toBeNull()
    expect(r.error).toBeNull()
    expect(port.deletes).toEqual([{ table: 'bookmarks', id: 'b1' }])
  })

  it('deleteError → 不收集 + error 透传', async () => {
    const port = createMemorySyncPort({ deleteError: () => ({ message: 'fk' }) })
    const r = await port.delete('bookmarks', 'b1', 'u1')
    expect(r.error).toEqual({ message: 'fk' })
    expect(port.deletes).toHaveLength(0)
  })

  it('selectSince 默认 → 空数组 + error null', async () => {
    const port = createMemorySyncPort()
    const r = await port.selectSince('bookmarks', 'u1', 100)
    expect(r.data).toEqual([])
    expect(r.error).toBeNull()
  })

  it('sinceRows 按表取 → 透传配置数组', async () => {
    const port = createMemorySyncPort({ sinceRows: { bookmarks: [{ id: 'b1' }, { id: 'b2' }] } })
    const r = await port.selectSince('bookmarks', 'u1', 100)
    expect(r.data).toEqual([{ id: 'b1' }, { id: 'b2' }])
  })

  it('sinceRows 他表无配置 → 空数组（按表隔离）', async () => {
    const port = createMemorySyncPort({ sinceRows: { bookmarks: [{ id: 'b1' }] } })
    const r = await port.selectSince('categories', 'u1', 100)
    expect(r.data).toEqual([])
  })

  it('selectSinceError → data null + error 透传（短路，不看 sinceRows）', async () => {
    const port = createMemorySyncPort({ sinceRows: { bookmarks: [{ id: 'b1' }] }, selectSinceError: { message: 'timeout' } })
    const r = await port.selectSince('bookmarks', 'u1', 100)
    expect(r.data).toBeNull()
    expect(r.error).toEqual({ message: 'timeout' })
  })

  it('selectSoftDeleted 默认 → 空数组', async () => {
    const port = createMemorySyncPort()
    const r = await port.selectSoftDeleted('bookmarks', 'u1', 100)
    expect(r.data).toEqual([])
  })

  it('softDeleted 按表取 → 透传', async () => {
    const port = createMemorySyncPort({ softDeleted: { bookmarks: [{ id: 'b1', updated_at_num: 200 }] } })
    const r = await port.selectSoftDeleted('bookmarks', 'u1', 100)
    expect(r.data).toEqual([{ id: 'b1', updated_at_num: 200 }])
  })

  it('selectAllIds 默认 → 空数组', async () => {
    const port = createMemorySyncPort()
    const r = await port.selectAllIds('bookmarks', 'u1')
    expect(r.data).toEqual([])
    expect(r.error).toBeNull()
  })

  it('allIds 按表取 → 透传', async () => {
    const port = createMemorySyncPort({ allIds: { bookmarks: [{ id: 'b1' }, { id: 'b2' }] } })
    const r = await port.selectAllIds('bookmarks', 'u1')
    expect(r.data).toEqual([{ id: 'b1' }, { id: 'b2' }])
  })

  it('allIdsError 按表 → data null + error 透传（短路 allIds）', async () => {
    const port = createMemorySyncPort({
      allIds: { bookmarks: [{ id: 'b1' }] },
      allIdsError: { bookmarks: { message: 'rls', code: '42501' } },
    })
    const r = await port.selectAllIds('bookmarks', 'u1')
    expect(r.data).toBeNull()
    expect(r.error).toEqual({ message: 'rls', code: '42501' })
  })

  it('allIdsError 他表无配置 → 走 allIds 配置正常返回', async () => {
    const port = createMemorySyncPort({
      allIdsError: { categories: { message: 'c-err' } },
      allIds: { bookmarks: [{ id: 'b1' }] },
    })
    const r = await port.selectAllIds('bookmarks', 'u1')
    expect(r.data).toEqual([{ id: 'b1' }])
    expect(r.error).toBeNull()
  })

  it('upsert/delete/update 调用互不污染各自 record 数组', async () => {
    const port = createMemorySyncPort()
    await port.upsert('bookmarks', { id: 'b1' })
    await port.update('categories', 'c1', 'u1', { name: 'n' })
    await port.delete('bookmarks', 'b2', 'u1')
    expect(port.upserts).toHaveLength(1)
    expect(port.updates).toHaveLength(1)
    expect(port.deletes).toHaveLength(1)
  })
})

// ── 2. getSyncRemotePort / setSyncRemotePort 注入回退 ──
describe('getSyncRemotePort / setSyncRemotePort — 注入回退契约', () => {
  afterEach(() => { setSyncRemotePort(null) })

  it('未注入 → 返回默认 port（CloudBase 端口实例，有 update 方法）', () => {
    setSyncRemotePort(null)
    const port = getSyncRemotePort()
    expect(typeof port.update).toBe('function')
    expect(typeof port.upsert).toBe('function')
  })

  it('注入 fake → getSyncRemotePort 返回 fake', () => {
    const fake: SyncRemotePort = {
      upsert: vi.fn(),
      update: vi.fn(),
      delete: vi.fn(),
      selectSince: vi.fn(),
      selectSoftDeleted: vi.fn(),
      selectAllIds: vi.fn(),
      selectGraveyardIds: vi.fn(),
    }
    setSyncRemotePort(fake)
    expect(getSyncRemotePort()).toBe(fake)
  })

  it('setSyncRemotePort(null) → 回退默认 port（不再是 fake）', () => {
    const fake: SyncRemotePort = {
      upsert: vi.fn(), update: vi.fn(), delete: vi.fn(),
      selectSince: vi.fn(), selectSoftDeleted: vi.fn(), selectAllIds: vi.fn(),
      selectGraveyardIds: vi.fn(),
    }
    setSyncRemotePort(fake)
    expect(getSyncRemotePort()).toBe(fake)
    setSyncRemotePort(null)
    expect(getSyncRemotePort()).not.toBe(fake)
  })
})
