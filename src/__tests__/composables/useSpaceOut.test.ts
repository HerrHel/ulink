/**
 * 从私密空间移回主页（2026-12-26）。真实存储与加解密，云端是内存假实现，全部假数据。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { cloud, port, freshDevice, bookmark, put, sealed, openWith, localCanary, PW_OLD } from '../helpers/keyAuditKit.js'
import { unlockVaultForTest, decryptStoredVault, VAULT_IDB_KEY } from '../helpers/vaultTestKit.js'
vi.mock('../../lib/dbApi.js', async () => {
  const kit = await import('../helpers/keyAuditCloud.js')
  return { dbFrom: kit.fakeDbFrom, dbRpc: async () => ({ data: null, error: null }) }
})
vi.mock('../../composables/domain/useSyncRealtime.js', () => ({ subscribeRealtime: vi.fn(), unsubscribeRealtime: vi.fn() }))
import { useE2E } from '../../composables/domain/useE2E.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useVaultStore } from '../../stores/vault.js'
import { useToastStore } from '../../stores/toast.js'
import { useUIStore } from '../../stores/ui.js'
import { clearAllSyncOps, idbGet, idbSet } from '../../stores/storage.js'
import * as persist from '../../stores/persist.js'
import { flushSaveAppData } from '../../stores/app.js'
import { setSyncRemotePort } from '../../composables/domain/syncRemotePort.js'
import { enqueueDirtyAsOps, pushFromQueue } from '../../composables/domain/syncPush.js'
import { pullChanges } from '../../composables/domain/syncPull.js'
import { useSpaceMove } from '../../composables/domain/useSpaceMove.js'
import { moveBatchOutOfVault, moveOutOfVault } from '../../composables/domain/useSpaceOut.js'
import { setPrivateSpace } from '../../lib/privateSpace.js'

const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
type Any = Record<string, any>
const main = async () => await idbGet('linkvault_v2') as Any
const vault = async () => await decryptStoredVault(await idbGet(VAULT_IDB_KEY)) as Any
const cat = (id: string, name: string) => ({ id, name, icon: 'folder', color: '#111111', order: 3 })
const group = (id: string, extra: Any = {}) => ({
  id, name: `n-${id}`, categoryId: 'uncategorized', icon: '', order: 0, isExpanded: true, attributes: {}, bookmarkIds: [],
  notes: '', updatedAt: 1000, useCount: 0, ...extra,
})

beforeEach(async () => {
  cloud.reset(); setSyncRemotePort(port); setPrivateSpace(false)
  await clearAllSyncOps(); await idbSet('linkvault_v2', null); await idbSet(VAULT_IDB_KEY, null)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
})
afterEach(() => { setSyncRemotePort(null); vi.restoreAllMocks() })

/** 主页有一条 m，私密空间有给定内容，人在私密空间里 */
async function inVault(v: { bookmarks?: unknown[]; siblingGroups?: unknown[]; categories?: unknown[]; customAttributes?: unknown[] }, home: { categories?: unknown[]; customAttributes?: unknown[] } = {}) {
  const ds = freshDevice()
  await unlockVaultForTest()
  await persist.saveData({ bookmarks: [], siblingGroups: [], categories: [], customAttributes: [], ...v } as never, 'vault')
  put(ds, [bookmark('m')])
  for (const c of home.categories ?? []) ds.categories.push(c as never)
  for (const a of home.customAttributes ?? []) ds.customAttributes.push(a as never)
  ds._syncMaps()
  await flushSaveAppData()
  await ds.switchSpace('vault')
  expect(useUIStore().curSpace).toBe('vault')
  return ds
}
/** 点「移回主页」并回答询问 */
async function move(target: Parameters<typeof moveOutOfVault>[0], yes = true) {
  const p = moveOutOfVault(target)
  await wait(5)
  expect(useToastStore().confirmOpen).toBe(true)
  useToastStore().resolveConfirm(yes)
  return p
}
const titled = (list: Any[], title: string) => list.find(b => b.title === title || b.name === title)!

describe('移回主页', () => {
  it('移入又移出：换新 id，回主页后能推上云，拉取后不会再消失', async () => {
    const ds = freshDevice(); await unlockVaultForTest()
    put(ds, [bookmark('x'), bookmark('m')])
    for (const id of ['x', 'm']) { ds._markDirty(id); ds._newIds.add(id) }
    await enqueueDirtyAsOps(); await pushFromQueue()
    await useSpaceMove().moveBookmarksToVault(['x'])
    await enqueueDirtyAsOps(); await pushFromQueue()
    expect(cloud.tables.bookmarks.has('x')).toBe(false)
    await ds.switchSpace('vault')
    expect(await move({ bookmarks: ['x'] })).toBe(true)
    expect(ds.bookmarks).toHaveLength(0)
    expect((await vault()).bookmarks).toEqual([])
    await ds.switchSpace('main')
    const b = titled(ds.bookmarks, 't-x')
    expect(b.id).not.toBe('x')
    expect(ds.bookmarkMap.m).toBeTruthy()
    await enqueueDirtyAsOps(); expect(await pushFromQueue()).toBe(true)
    expect(cloud.tables.bookmarks.get(b.id)?.title).toBe('t-x')
    await pullChanges(true)
    expect(titled(ds.bookmarks, 't-x').deletedAt ?? null).toBeNull()
  })

  it('没登录也会记下待同步，登录后能补推', async () => {
    const ds = await inVault({ bookmarks: [bookmark('p')] })
    await move({ bookmarks: ['p'] })
    const id = titled((await main()).bookmarks, 't-p').id
    expect(JSON.parse((await main())._pendingSync).added).toContain(id)
    await ds.switchSpace('main')
    expect(ds._newIds.has(id)).toBe(true)
  })

  it('子书签跟着走并保持层级；没选中的留在私密空间', async () => {
    await inVault({ bookmarks: [bookmark('p'), bookmark('c', { parentId: 'p' }), bookmark('stay')] })
    await move({ bookmarks: ['p'] })
    const bms = (await main()).bookmarks
    expect(titled(bms, 't-c').parentId).toBe(titled(bms, 't-p').id)
    expect((await vault()).bookmarks.map((b: Any) => b.id)).toEqual(['stay'])
  })

  it('移出书签不会把引用它的私密笔记一起带出去', async () => {
    await inVault({ bookmarks: [bookmark('p')], siblingGroups: [group('g', { bookmarkIds: ['p'], notes: '<p>私密正文</p>' })] })
    await move({ bookmarks: ['p'] })
    expect(JSON.stringify(await main())).not.toContain('私密正文')
    expect((await vault()).siblingGroups[0].bookmarkIds).toEqual([])
  })

  it('移出笔记：成员和正文里的卡片跟着换 id，不恢复公开分享', async () => {
    await inVault({
      bookmarks: [bookmark('p')],
      siblingGroups: [group('g', { bookmarkIds: ['p'], isPublic: true, notes: '<div data-bm-id="p"></div><div data-bm-id="ref:g"></div>' })],
    })
    await move({ groups: ['g'] })
    const m = await main()
    const g = titled(m.siblingGroups, 'n-g'), b = titled(m.bookmarks, 't-p')
    expect(g.bookmarkIds).toEqual([b.id])
    expect(g.notes).toBe(`<div data-bm-id="${b.id}"></div><div data-bm-id="ref:${g.id}"></div>`)
    expect(g.isPublic).toBe(false)
    expect((await vault()).siblingGroups).toEqual([])
  })

  it('整个分类：主页没有就新建，书签和笔记仍在该分类下', async () => {
    await inVault({ categories: [cat('c1', '秘密分类')], bookmarks: [bookmark('p', { categoryId: 'c1' })], siblingGroups: [group('g', { categoryId: 'c1' })] })
    await move({ category: 'c1' })
    const m = await main()
    const c = titled(m.categories, '秘密分类')
    expect(c.id).not.toBe('c1')
    expect(titled(m.bookmarks, 't-p').categoryId).toBe(c.id)
    expect(titled(m.siblingGroups, 'n-g').categoryId).toBe(c.id)
    expect((await vault()).categories.some((x: Any) => x.id === 'c1')).toBe(false)
  })

  it('只移一条：主页有同名分类和标签就归进去，没有分类则放未分类', async () => {
    await inVault({
      categories: [cat('c1', '工作'), cat('c2', '只在私密')],
      customAttributes: [{ id: 'a1', name: '重要', type: 'boolean' }],
      bookmarks: [bookmark('p', { categoryId: 'c1', attributes: { a1: true } }), bookmark('q', { categoryId: 'c2' })],
    }, { categories: [cat('home-c', '工作')], customAttributes: [{ id: 'home-a', name: '重要', type: 'boolean' }] })
    await move({ bookmarks: ['p', 'q'] })
    const m = await main()
    expect(titled(m.bookmarks, 't-p').categoryId).toBe('home-c')
    expect(titled(m.bookmarks, 't-p').attributes).toEqual({ 'home-a': true })
    expect(titled(m.bookmarks, 't-q').categoryId).toBe('uncategorized')
    expect(JSON.stringify(m.categories)).not.toContain('只在私密')
  })

  it('批量：书签和笔记一次询问，完成后退出多选', async () => {
    await inVault({ bookmarks: [bookmark('p')], siblingGroups: [group('g')] })
    const ui = useUIStore(); ui.batchMode = true; ui.batchSelected.push('p', 'group:g')
    const p = moveBatchOutOfVault([...ui.batchSelected]); await wait(5); useToastStore().resolveConfirm(true); await p
    expect(ui.batchMode).toBe(false)
    const m = await main()
    expect(titled(m.bookmarks, 't-p') && titled(m.siblingGroups, 'n-g')).toBeTruthy()
  })
})

describe('移回主页：密码', () => {
  it('已加密的原样带走能打开，明文的先加密再写入主页', async () => {
    const ds = freshDevice(); await unlockVaultForTest()
    expect(await useE2E().setupMasterPassword(PW_OLD)).toBe(true)
    const pw = await sealed('S1', useE2EStore().cryptoKey as CryptoKey)
    await persist.saveData({ bookmarks: [bookmark('p', { password: pw }), bookmark('q', { password: btoa('S2') })], siblingGroups: [], categories: [], customAttributes: [] } as never, 'vault')
    put(ds, [bookmark('m')]); await flushSaveAppData(); await ds.switchSpace('vault')
    await move({ bookmarks: ['p', 'q'] })
    const bms = (await main()).bookmarks
    expect(await openWith(PW_OLD, localCanary()!, titled(bms, 't-p').password)).toBe('S1')
    expect(await openWith(PW_OLD, localCanary()!, titled(bms, 't-q').password)).toBe('S2')
  })

  it('主密码锁着、又有未加密的密码：不移，提示先解锁', async () => {
    const ds = await inVault({ bookmarks: [bookmark('q', { password: btoa('S2') })] })
    useE2EStore().setEnabled(true)
    expect(await move({ bookmarks: ['q'] })).toBe(false)
    expect(ds.bookmarkMap.q).toBeTruthy()
    expect((await main()).bookmarks).toHaveLength(1)
  })
})

describe('移回主页：中断与失败', () => {
  it('点取消什么都不动', async () => {
    const ds = await inVault({ bookmarks: [bookmark('p')] })
    expect(await move({ bookmarks: ['p'] }, false)).toBe(false)
    expect(ds.bookmarkMap.p).toBeTruthy()
    expect((await main()).bookmarks).toHaveLength(1)
  })

  it('询问时已自动锁定，再点确定也不移', async () => {
    await inVault({ bookmarks: [bookmark('p')] })
    const p = moveOutOfVault({ bookmarks: ['p'] }); await wait(5)
    useVaultStore().lock()
    useToastStore().resolveConfirm(true)
    expect(await p).toBe(false)
    expect((await main()).bookmarks).toHaveLength(1)
  })

  it('主页读不出或写不进：内容留在私密空间', async () => {
    const ds = await inVault({ bookmarks: [bookmark('p')] })
    const read = vi.spyOn(persist, 'loadFromIDB').mockResolvedValueOnce(null)
    expect(await move({ bookmarks: ['p'] })).toBe(false)
    read.mockRestore()
    const write = vi.spyOn(persist, 'saveData').mockResolvedValueOnce(false)
    expect(await move({ bookmarks: ['p'] })).toBe(false)
    write.mockRestore()
    expect(ds.bookmarkMap.p).toBeTruthy()
    expect((await main()).bookmarks).toHaveLength(1)
  })

  it('移到一半锁定并返回主页：等搬完再切，两边都不丢不重', async () => {
    const ds = await inVault({ bookmarks: [bookmark('p'), bookmark('stay')] })
    const p = moveOutOfVault({ bookmarks: ['p'] }); await wait(5)
    useToastStore().resolveConfirm(true)
    const real = persist.saveData
    let back!: Promise<void>
    const spy = vi.spyOn(persist, 'saveData').mockImplementationOnce((...a) => {
      useVaultStore().lock(); back = ds.switchSpace('main')
      return real(...a)
    })
    expect(await p).toBe(true); await back; spy.mockRestore()
    expect(useUIStore().curSpace).toBe('main')
    expect(ds.bookmarks.filter(b => b.title === 't-p')).toHaveLength(1)
    expect((await vault()).bookmarks.map((b: Any) => b.id)).toEqual(['stay'])
  })
})
