/**
 * 锁定状态下的同步、移入私密空间、换账号审查（2026-12-25）。假数据。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { cloud, port, freshDevice, bookmark, sealed, put, USER, PW_OLD } from '../helpers/keyAuditKit.js'
import { unlockVaultForTest, decryptStoredVault, VAULT_IDB_KEY } from '../helpers/vaultTestKit.js'

vi.mock('../../lib/dbApi.js', async () => {
  const kit = await import('../helpers/keyAuditCloud.js')
  return { dbFrom: kit.fakeDbFrom, dbRpc: async () => ({ data: null, error: null }) }
})
/** 加锁任务（含解锁后没人等的后台同步），行为与 jsdom 下的真实现一致：直接执行 */
const locked = vi.hoisted(() => [] as Promise<unknown>[])
vi.mock('../../lib/withLock.js', () => ({
  withLock: <T>(_name: string, fn: () => Promise<T>) => {
    const p = fn()
    locked.push(p.catch(() => {}))
    return p
  },
}))
vi.mock('../../composables/domain/useSyncRealtime.js', () => ({ subscribeRealtime: vi.fn(), unsubscribeRealtime: vi.fn() }))

import { useE2E } from '../../composables/domain/useE2E.js'
import { useE2ECipher } from '../../composables/domain/e2eCipher.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useVaultStore } from '../../stores/vault.js'
import { useSyncStore } from '../../stores/sync.js'
import { useVault } from '../../composables/domain/useVault.js'
import { useSpaceMove } from '../../composables/domain/useSpaceMove.js'
import { clearAllSyncOps, drainSyncOps, idbGet, idbSet } from '../../stores/storage.js'
import { setSyncRemotePort } from '../../composables/domain/syncRemotePort.js'
import { enqueueDirtyAsOps, pushFromQueue } from '../../composables/domain/syncPush.js'
import { pullChanges } from '../../composables/domain/syncPull.js'
import { resolveConflict } from '../../composables/domain/useSyncConflict.js'
import { __resetInitialSync } from '../../composables/domain/useCloudSync.js'
import { flushSaveAppData } from '../../stores/app.js'
import { ensureOwnerFor, initDataOwner, __resetDataOwnerForTest } from '../../lib/dataOwner.js'
import { saveData } from '../../stores/persist.js'

const key = () => useE2EStore().cryptoKey as CryptoKey
const row = (id: string) => cloud.tables.bookmarks.get(id)!
const cipherName = async (v: string) => (await useE2ECipher().encryptItem('bookmark', { username: v })).username as string
const vaultRows = async () => (await decryptStoredVault(await idbGet(VAULT_IDB_KEY)))?.bookmarks ?? []
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))

/** 等后台同步做完（真实应用里后续推送会排在同步锁后面） */
const settled = () => Promise.all(locked.splice(0))

/** 换仓后真实页面会整页重载，测试里复位模块缓存代替 */
async function reload() { __resetDataOwnerForTest(); await initDataOwner() }

/** 读某个 IDB 键一直失败，直到 restore */
function failNextRead(target: string) {
  const real = IDBObjectStore.prototype.get as (k: unknown) => IDBRequest
  let hit = false
  const spy = vi.spyOn(IDBObjectStore.prototype, 'get').mockImplementation(function (this: IDBObjectStore, k: unknown) {
    if (k === target) { hit = true; throw new DOMException('读取失败', 'UnknownError') }
    return real.call(this, k)
  } as never)
  return { get hit() { return hit }, restore: () => spy.mockRestore() }
}

beforeEach(async () => {
  cloud.reset()
  setSyncRemotePort(port)
  await clearAllSyncOps()
  await idbSet('linkvault_v2', null)
  await idbSet(VAULT_IDB_KEY, null)
  __resetInitialSync()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
})
afterEach(async () => {
  vi.useRealTimers()
  // 解锁后的后台同步没人等：等它做完再收尾，否则会把「已同步过」标记写进下一例的新设备
  await settled()
  setSyncRemotePort(null)
  vi.restoreAllMocks()
})

/** 本机与云端都有 x，账号名与密码已加密上云，并完成过一次拉取 */
async function synced() {
  const ds = freshDevice()
  expect(await useE2E().setupMasterPassword(PW_OLD)).toBe(true)
  put(ds, [bookmark('x', { username: 'old-name', password: await sealed('p1', key()), updatedAt: Date.now() - 3_600_000 })])
  ds._markDirty('x'); ds._newIds.add('x')
  await enqueueDirtyAsOps()
  expect(await pushFromQueue()).toBe(true)
  expect(await pullChanges()).toBe(true)
  await wait(5)
  return ds
}
/** 过一阵子才解锁：同步游标早已越过这次改动 */
function passCursor() {
  const now = performance.now()
  useSyncStore().advancePull([{ updated_at: new Date(Date.now() + 3_600_000).toISOString() }], now, now)
}
/** 他端改动；at = 他端设备自报时间 */
const other = (patch: Record<string, unknown>, at: number) =>
  cloud.tables.bookmarks.set('x', { ...row('x'), ...patch, updated_at_num: at, updated_at: new Date(Date.now() + 1).toISOString() })

describe('锁定状态下拉取', () => {
  it('他端时钟正常：锁定时拉到新账号名，解锁后显示新值', async () => {
    const ds = await synced()
    const name = await cipherName('new-name')
    useE2EStore().lock()
    other({ username: name }, Date.now() + 1000)
    await pullChanges()
    expect(await useE2E().unlock(PW_OLD)).toBe(true)
    expect(ds.bookmarkMap.x.username).toBe('new-name')
  })

  it('他端时钟偏慢：锁定时拉到新账号名，超过重叠窗口才解锁也应显示新值', async () => {
    const ds = await synced()
    const name = await cipherName('new-name')
    useE2EStore().lock()
    other({ username: name }, Date.now() - 2 * 3_600_000)
    await pullChanges()
    passCursor()
    expect(await useE2E().unlock(PW_OLD)).toBe(true)
    await settled()
    await pullChanges()
    expect(ds.bookmarkMap.x.username).toBe('new-name')
  })

  it('他端时钟偏慢：密码字段（整块密文）锁定时也能更新', async () => {
    const ds = await synced()
    const p = await sealed('p2', key())
    useE2EStore().lock()
    other({ password: `${p.salt}.${p.iv}.${p.data}` }, Date.now() - 2 * 3_600_000)
    await pullChanges()
    expect(ds.bookmarkMap.x.password).toMatchObject({ iv: p.iv, data: p.data })
  })

  it('两端都改了账号名且本机锁着：应提示冲突，不能解锁后静默盖掉他端', async () => {
    const ds = await synced()
    const name = await cipherName('theirs')
    ds.updateBookmark('x', { username: 'mine' })
    await enqueueDirtyAsOps()
    useE2EStore().lock()
    other({ username: name }, Date.now() + 1000)
    await pullChanges()
    passCursor()
    await useE2E().unlock(PW_OLD)
    await settled()
    await pushFromQueue()
    const cloudName = (await useE2ECipher().decryptItem('bookmark', { username: row('x').username })).username
    const asked = useSyncStore().conflicts.some(c => c.id === 'x')
    expect(asked || cloudName === 'theirs').toBe(true)
  })
})

describe('密文与逐字段合并', () => {
  it('同一份密文来回同步不报冲突；两端各改密码会提示，两种选择都得到完整可解的密码', async () => {
    for (const keepLocal of [true, false]) {
      cloud.reset(); await clearAllSyncOps(); __resetInitialSync()
      const ds = await synced()
      await pullChanges()
      expect(useSyncStore().conflicts).toHaveLength(0)
      const theirs = await sealed('theirs', key())
      ds.updateBookmark('x', { password: await sealed('mine', key()) })
      other({ password: `${theirs.salt}.${theirs.iv}.${theirs.data}` }, Date.now() + 1000)
      await enqueueDirtyAsOps()
      await pullChanges()
      expect(useSyncStore().conflicts.map(c => c.id)).toEqual(['x'])
      resolveConflict('x', keepLocal)
      await wait(30) // 清旧修改是异步的
      await enqueueDirtyAsOps(); await pushFromQueue()
      const { decryptPasswordWithKey } = await import('../../crypto.js')
      const want = keepLocal ? 'mine' : 'theirs'
      expect(await decryptPasswordWithKey(ds.bookmarkMap.x.password, key())).toBe(want)
      expect(await decryptPasswordWithKey(row('x').password as never, key())).toBe(want)
    }
  })
})

describe('移入私密空间', () => {
  it('私密空间写入失败时主页数据原样保留', async () => {
    const ds = freshDevice()
    await unlockVaultForTest()
    put(ds, [bookmark('x')])
    const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(() => { throw new DOMException('满', 'QuotaExceededError') })
    await useSpaceMove().moveBookmarksToVault(['x'])
    spy.mockRestore()
    expect(ds.bookmarkMap.x).toBeTruthy()
  })

  it('移入后：私密副本完整，主页缓存、本机历史、上传队列里没有它的内容', async () => {
    const ds = freshDevice()
    await unlockVaultForTest()
    const marker = 'private-marker-77'
    put(ds, [bookmark('p'), bookmark('c', { parentId: 'p', notes: marker, attributes: { tag1: true }, password: 'YWJj' })])
    ds.customAttributes = [{ id: 'tag1', name: '标签', type: 'boolean' }] as never
    ds._syncMaps()
    ds.updateBookmark('c', { title: marker })
    await wait(600)
    await flushSaveAppData()
    await useSpaceMove().moveBookmarksToVault(['p'])
    await wait(600)
    await flushSaveAppData()
    await enqueueDirtyAsOps()
    const c = (await vaultRows()).find((b: { id: string }) => b.id === 'c')
    expect(c).toMatchObject({ parentId: 'p', notes: marker, title: marker, password: 'YWJj', attributes: { tag1: true } })
    const ls = Array.from({ length: localStorage.length }, (_, i) => localStorage.getItem(localStorage.key(i)!)).join('\n')
    expect(ls).not.toContain(marker)
    expect(JSON.stringify(await idbGet('linkvault_v2'))).not.toContain(marker)
    const ops = await drainSyncOps()
    expect(JSON.stringify(ops)).not.toContain(marker)
    expect(ops.some(o => o.itemId === 'c' && o.action === 'delete')).toBe(true)
  })

  it('私密空间已有同一条的旧副本时，主页较新的内容不应丢失', async () => {
    const ds = freshDevice()
    await unlockVaultForTest()
    await saveData({ bookmarks: [bookmark('x', { notes: '旧备注' })], siblingGroups: [], categories: [], customAttributes: [] } as never, 'vault')
    put(ds, [bookmark('x', { notes: '新备注', updatedAt: Date.now() })])
    await useSpaceMove().moveBookmarksToVault(['x'])
    const kept = JSON.stringify([await vaultRows(), ds.bookmarks])
    expect(kept).toContain('新备注')
    // 被替下的旧版进了它的版本历史，且是密文
    expect(localStorage.getItem('lv_hist:x')).not.toContain('旧备注')
    const { readVaultHistory } = await import('../../stores/vaultHistory.js')
    expect((await readVaultHistory('x'))[0].data.notes).toBe('旧备注')
  })

  it('读取私密空间偶发失败时应中止移动，不能当成空库覆盖原有私密内容', async () => {
    const ds = freshDevice()
    await unlockVaultForTest()
    await saveData({ bookmarks: [bookmark('old-private')], siblingGroups: [], categories: [], customAttributes: [] } as never, 'vault')
    put(ds, [bookmark('x')])
    const f = failNextRead(VAULT_IDB_KEY)
    await useSpaceMove().moveBookmarksToVault(['x']).catch(() => {})
    f.restore()
    expect(f.hit).toBe(true)
    expect(ds.bookmarkMap.x).toBeTruthy()
    expect((await vaultRows()).map((b: { id: string }) => b.id)).toContain('old-private')
  })
})

describe('换账号与自动锁定', () => {
  it('换到别的账号再换回来，私密空间密文与密钥包都在', async () => {
    freshDevice()
    await initDataOwner()
    await ensureOwnerFor(USER)
    await unlockVaultForTest()
    await saveData({ bookmarks: [bookmark('priv')], siblingGroups: [], categories: [], customAttributes: [] } as never, 'vault')
    localStorage.setItem('lv_vault_canary', '{"canary":"c","salt":[1]}')
    expect(await ensureOwnerFor('u-other')).toBe('switched')
    expect(await idbGet(VAULT_IDB_KEY)).toBeNull()
    expect(localStorage.getItem('lv_vault_canary')).toBeNull()
    await reload()
    expect(await ensureOwnerFor(USER)).toBe('switched')
    expect((await vaultRows()).map((b: { id: string }) => b.id)).toEqual(['priv'])
    expect(localStorage.getItem('lv_vault_canary')).toContain('"c"')
  })

  it('换账号时读取私密空间偶发失败，应中止换仓而不是把它清空', async () => {
    freshDevice()
    await initDataOwner()
    await ensureOwnerFor(USER)
    await unlockVaultForTest()
    await saveData({ bookmarks: [bookmark('priv')], siblingGroups: [], categories: [], customAttributes: [] } as never, 'vault')
    const f = failNextRead(VAULT_IDB_KEY)
    expect(await ensureOwnerFor('u-other')).toBe('failed')
    f.restore()
    expect(f.hit).toBe(true)
    await reload()
    await ensureOwnerFor(USER)
    await reload()
    expect((await vaultRows()).map((b: { id: string }) => b.id)).toEqual(['priv'])
  })

  it.each(['e2e', 'vault'] as const)('电脑休眠一小时后唤醒，%s 应已锁定', async (which) => {
    freshDevice()
    vi.useFakeTimers()
    const s = which === 'e2e' ? useE2EStore() : useVaultStore()
    s.setUnlocked(true)
    s.initVisibilityLock(); s.resetLockTimer()
    const vis = vi.spyOn(document, 'visibilityState', 'get')
    vis.mockReturnValue('hidden'); document.dispatchEvent(new Event('visibilitychange'))
    // 休眠：时钟前进但计时器没机会执行；唤醒后先收到「回到前台」
    vi.setSystemTime(Date.now() + 3_600_000)
    vis.mockReturnValue('visible'); document.dispatchEvent(new Event('visibilitychange'))
    expect(which === 'e2e' ? useE2EStore().isUnlocked : useVaultStore().isVaultUnlocked).toBe(false)
  })

  it.each(['e2e', 'vault'] as const)('唤醒后没有「回到前台」事件，用户直接动鼠标，%s 也应锁定而不是续期', (which) => {
    freshDevice()
    vi.useFakeTimers()
    const s = which === 'e2e' ? useE2EStore() : useVaultStore()
    s.setUnlocked(true); s.resetLockTimer()
    vi.setSystemTime(Date.now() + 3_600_000)
    s.resetLockTimer()
    expect(which === 'e2e' ? useE2EStore().isUnlocked : useVaultStore().isVaultUnlocked).toBe(false)
  })

  it('解锁私密空间后倒计时真的启动：5 分钟不动就锁', async () => {
    freshDevice()
    const v = useVault()
    expect(await v.setupVaultPassword('fake-vault-pw', v.generateRecoveryKey())).toBe(true)
    v.lockVault()
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    expect(await v.unlockVault('fake-vault-pw')).toBe(true)
    vi.advanceTimersByTime(4 * 60_000)
    expect(useVaultStore().isVaultUnlocked).toBe(true)
    vi.advanceTimersByTime(61_000)
    expect(useVaultStore().isVaultUnlocked).toBe(false)
  })
})
