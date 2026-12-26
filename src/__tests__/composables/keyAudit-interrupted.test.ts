/**
 * 主密码 / 加密 / 私密空间第二轮（2026-12-26）：多设备绑定恢复密钥、中途锁定或离开时不丢不漏。假数据。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { cloud, port, freshDevice, localCanary, bookmark, sealed, openWith, put, PW_OLD, PW_NEW } from '../helpers/keyAuditKit.js'
import { unlockVaultForTest, VAULT_IDB_KEY } from '../helpers/vaultTestKit.js'
vi.mock('../../lib/dbApi.js', async () => {
  const kit = await import('../helpers/keyAuditCloud.js')
  return { dbFrom: kit.fakeDbFrom, dbRpc: async () => ({ data: null, error: null }) }
})
vi.mock('../../composables/domain/useSyncRealtime.js', () => ({ subscribeRealtime: vi.fn(), unsubscribeRealtime: vi.fn() }))
import { useE2E } from '../../composables/domain/useE2E.js'
import { useE2ECipher } from '../../composables/domain/e2eCipher.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useToastStore } from '../../stores/toast.js'
import { useSyncStore } from '../../stores/sync.js'
import { clearAllSyncOps, idbSet } from '../../stores/storage.js'
import { saveData } from '../../stores/persist.js'
import { flushSaveAppData } from '../../stores/app.js'
import { setSyncRemotePort } from '../../composables/domain/syncRemotePort.js'
import { enqueueDirtyAsOps, pushFromQueue } from '../../composables/domain/syncPush.js'
import { pullChanges } from '../../composables/domain/syncPull.js'
import { setPrivateSpace } from '../../lib/privateSpace.js'
import { ensurePrivateAi } from '../../lib/ai/privateAi.js'
import { openVaultSessions, closeVaultSessions, createNewSession, updateSession, loadSessions } from '../../lib/ai/chatSessions.js'
import { useDeadLinkChecker } from '../../composables/domain/useDeadLinkChecker.js'
const key = () => useE2EStore().cryptoKey as CryptoKey
const row = (id: string) => cloud.tables.bookmarks.get(id)!
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
const legacy = (c: Record<string, unknown> | null) => { const { rk_pub: _a, rk_priv: _b, rk_key: _c, ...r } = c!; return r }
beforeEach(async () => {
  cloud.reset(); setSyncRemotePort(port); setPrivateSpace(false)
  await clearAllSyncOps(); await idbSet('linkvault_v2', null); await idbSet(VAULT_IDB_KEY, null)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
})
afterEach(() => { setSyncRemotePort(null); vi.restoreAllMocks() })
async function deviceA(rk?: string) {
  const ds = freshDevice(); const e2e = useE2E()
  expect(await e2e.setupMasterPassword(PW_OLD, rk)).toBe(true)
  put(ds, [bookmark('x', { username: 'u1', password: await sealed('S', key()) })])
  ds._markDirty('x'); ds._newIds.add('x'); await enqueueDirtyAsOps(); await pushFromQueue()
  return ds
}
describe('主密码与私密空间：多设备、多标签页与中途离开', () => {
  it.each(['直接改密', '先核对再改密'])('一台补绑后，另一台%s，恢复密钥仍能找回密码', async (how) => {
    const rk = useE2E().generateRecoveryKey()
    const ds = await deviceA(rk)
    const pw = ds.bookmarkMap.x.password, old = legacy(localCanary())
    cloud.security.master_canary = old
    freshDevice({ canary: old })
    const b = useE2E(); await b.unlock(PW_OLD); expect(await b.bindRecoveryKey(rk)).toBe(true); await wait(50)
    expect((cloud.security.master_canary as Record<string, unknown>).rk_priv).toBeTruthy()
    const a = freshDevice({ canary: old }); put(a, [bookmark('x', { password: pw })])
    const e = useE2E(); await e.unlock(PW_OLD)
    if (how !== '直接改密') await e.detectCloudCanaryMismatch()
    await e.changeMasterPassword('', 'fake-middle-pass'); e.lock()
    expect(await e.resetWithRecoveryKey(rk, PW_NEW)).toBe(true)
    expect(await openWith(PW_NEW, localCanary()!, a.bookmarkMap.x.password)).toBe('S')
  })
  it('另一台核对后显示已绑定', async () => {
    const rk = useE2E().generateRecoveryKey(); await deviceA(rk)
    const old = legacy(localCanary())
    freshDevice({ canary: old }); const e = useE2E(); await e.unlock(PW_OLD); await e.detectCloudCanaryMismatch()
    expect(e.recoveryState.value).toBe('bound')
  })
  it('在私密空间里首次设主密码，回主页后账号密码应加密上云', async () => {
    const ds = freshDevice(); await unlockVaultForTest()
    put(ds, [bookmark('x', { username: 'plain-user', password: 'plain-pass' })])
    ds._markDirty('x'); ds._newIds.add('x'); await enqueueDirtyAsOps(); await pushFromQueue(); await flushSaveAppData()
    await ds.switchSpace('vault')
    expect(await useE2E().setupMasterPassword(PW_OLD)).toBe(true)
    await ds.switchSpace('main'); await enqueueDirtyAsOps(); await pushFromQueue(); await wait(200)
    expect(JSON.stringify(row('x'))).not.toContain('plain-user')
    expect(JSON.stringify(ds.bookmarkMap.x.password)).not.toContain('plain-pass')
  })
  it('未绑定重设时拉取失败，恢复后云端账号名应改用新钥匙', async () => {
    const rk = useE2E().generateRecoveryKey(); const ds = await deviceA(rk)
    const old = legacy(localCanary()); cloud.security.master_canary = old; localStorage.setItem('lv_e2e_canary', JSON.stringify(old))
    useE2E().lock()
    const bad = { ...port, selectSince: async () => ({ data: null, error: { message: '503' } }) } as never
    setSyncRemotePort(bad)
    expect(await useE2E().resetWithRecoveryKey(rk, PW_NEW)).toBe(true); await wait(100)
    setSyncRemotePort(port)
    await pullChanges(); await enqueueDirtyAsOps(); await pushFromQueue()
    expect(ds.bookmarkMap.x.username).toBe('u1')
    expect(await openWith(PW_NEW, localCanary()!, row('x').username)).toBe('u1')
  })
  it('刚进入就新建会话又马上离开，旧的私密对话不丢', async () => {
    freshDevice(); await unlockVaultForTest(); setPrivateSpace(true)
    await openVaultSessions(); updateSession('vault-old', [{ id: '1', role: 'user', content: '旧对话', timestamp: 1 }] as never); await wait(50)
    closeVaultSessions()
    const p = openVaultSessions(); createNewSession(); await p; await wait(50); closeVaultSessions()
    await openVaultSessions()
    expect(loadSessions('vault').some(s => s.id === 'vault-old')).toBe(true)
  })
  it('询问框开着时已离开私密空间，当作不同意', async () => {
    freshDevice(); setPrivateSpace(true)
    const p = ensurePrivateAi(); await wait(10)
    setPrivateSpace(false)
    expect(useToastStore().confirmOpen).toBe(false)
    useToastStore().resolveConfirm(true)
    expect(await p).toBe(false)
  })
  it('私密空间里手动检测到一半离开，网址不写进明文记录', async () => {
    const ds = freshDevice(); await unlockVaultForTest()
    await saveData({ bookmarks: [bookmark('p', { url: 'http://192.168.1.9/PRIV' })], siblingGroups: [], categories: [], customAttributes: [] } as never, 'vault')
    put(ds, [bookmark('m')]); await flushSaveAppData(); await ds.switchSpace('vault')
    const c = useDeadLinkChecker(); let go!: (v: unknown) => void
    vi.stubGlobal('fetch', () => new Promise(r => { go = r }))
    ds.updateBookmark('p', { url: 'https://priv-site.example/PRIV' })
    const p = c.checkOne('p'); await wait(20)
    await ds.switchSpace('main'); go?.(new Response('{}', { status: 500 })); await Promise.race([p, wait(3000)])
    vi.unstubAllGlobals()
    const h = localStorage.getItem('lv_deadLinkHistory') || ''
    expect(h).not.toContain('priv-site'); expect(JSON.parse(h || '{}').p).toBeUndefined()
  }, 15000)
  it('拉取途中被锁定，他端账号改动解锁后仍能看到', async () => {
    const ds = await deviceA(); await pullChanges(); await wait(5)
    ds.bookmarkMap.x.updatedAt = Date.now()
    const name = (await useE2ECipher().encryptItem('bookmark', { username: 'new' })).username
    cloud.tables.bookmarks.set('x', { ...row('x'), username: name, updated_at_num: Date.now() - 7_200_000, updated_at: new Date(Date.now() + 1).toISOString() })
    setSyncRemotePort({ ...port, selectSince: async (...a: [never, never, never]) => { useE2EStore().lock(); return port.selectSince(...a) } } as never)
    await pullChanges(); setSyncRemotePort(port)
    const now = performance.now(); useSyncStore().advancePull([{ updated_at: new Date(Date.now() + 3_600_000).toISOString() }], now, now)
    await useE2E().unlock(PW_OLD); await wait(80)
    expect(ds.bookmarkMap.x.username).toBe('new')
  })
  it('改主密码后，其他标签页收到通知重新锁定', async () => {
    await deviceA()
    const ch = new BroadcastChannel('linkvault-data')
    const got: Array<{ type?: string; target?: string }> = []
    ch.onmessage = m => got.push(m.data)
    await useE2E().changeMasterPassword(PW_OLD, PW_NEW)
    await wait(30); ch.close()
    expect(got.some(m => m.type === 'locked' && m.target === 'e2e')).toBe(true)
  })
  it('断网改主密码期间他端绑定了恢复密钥，联网后绑定仍有效', async () => {
    const rk = useE2E().generateRecoveryKey()
    const ds = await deviceA(rk)
    const pw = ds.bookmarkMap.x.password, old = legacy(localCanary())
    cloud.security.master_canary = old
    freshDevice({ canary: old })
    const b = useE2E(); await b.unlock(PW_OLD); await b.bindRecoveryKey(rk); await wait(50)
    const bound = structuredClone(cloud.security.master_canary)
    const a = freshDevice({ canary: old }); put(a, [bookmark('x', { password: pw })])
    const e = useE2E(); await e.unlock(PW_OLD)
    cloud.security.master_canary = old; cloud.failWrite = true
    await e.changeMasterPassword('', 'fake-middle-pass')
    cloud.failWrite = false; cloud.security.master_canary = bound
    e.lock(); await e.ensureCloudCanarySynced()
    expect((cloud.security.master_canary as { canary: string }).canary).toBe((bound as { canary: string }).canary)
    await e.unlock('fake-middle-pass'); await wait(150)
    expect(localCanary()!.unsynced).toBeUndefined()
    e.lock()
    expect(await e.resetWithRecoveryKey(rk, PW_NEW)).toBe(true)
    expect(await openWith(PW_NEW, localCanary()!, a.bookmarkMap.x.password)).toBe('S')
  })
  it('解不开的旧私密对话原样另存，不被新对话盖掉', async () => {
    freshDevice(); await unlockVaultForTest(); setPrivateSpace(true)
    await openVaultSessions(); updateSession('vault-old', [{ id: '1', role: 'user', content: '旧对话', timestamp: 1 }] as never); await wait(50)
    const env = localStorage.getItem('lv_ai_vault_sessions_v1')
    closeVaultSessions(); await unlockVaultForTest(); await openVaultSessions()
    createNewSession(); await wait(50)
    expect(localStorage.getItem('lv_ai_vault_sessions_v1.unreadable')).toBe(env)
  })
})
