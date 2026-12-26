/**
 * 主密码生命周期审查（2026-12-25）：改密 / 跟随 / 重置 / 首次设置后，密码是否仍能解开。
 * 真实加解密、真实 Pinia 与本机存储，只有云端是内存假实现。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import {
  cloud, port, freshDevice, localCanary, bookmark, sealed, openWith, put, USER, PW_OLD, PW_NEW,
} from '../helpers/keyAuditKit.js'

vi.mock('../../lib/dbApi.js', async () => {
  const kit = await import('../helpers/keyAuditCloud.js')
  return { dbFrom: kit.fakeDbFrom, dbRpc: async () => ({ data: null, error: null }) }
})
vi.mock('../../composables/domain/useSyncRealtime.js', () => ({ subscribeRealtime: vi.fn(), unsubscribeRealtime: vi.fn() }))

import { useE2E } from '../../composables/domain/useE2E.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useUIStore } from '../../stores/ui.js'
import { clearAllSyncOps, idbSet, idbGet } from '../../stores/storage.js'
import { setSyncRemotePort } from '../../composables/domain/syncRemotePort.js'
import { enqueueDirtyAsOps, pushFromQueue } from '../../composables/domain/syncPush.js'
import { restoreFromHistory } from '../../composables/domain/useSyncHistory.js'
import { bmForm, openBmModal, saveBm } from '../../composables/domain/useBookmark.js'
import { flushSaveAppData } from '../../stores/app.js'

const SECRET = 'fake-site-pass'
const key = () => useE2EStore().cryptoKey as CryptoKey
const cloudPw = (id: string) => cloud.tables.bookmarks.get(id)!.password
const master = () => cloud.security.master_canary as Record<string, unknown>

beforeEach(async () => {
  cloud.reset()
  setSyncRemotePort(port)
  await clearAllSyncOps()
  await idbSet('linkvault_v2', null)
  await idbSet('linkvault_vault_v1', null)
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  Object.defineProperty(navigator, 'onLine', { value: true, configurable: true })
})
afterEach(() => { setSyncRemotePort(null); vi.restoreAllMocks() })

/** 设备 A：设好主密码并存一条带密码的书签，推上云 */
async function deviceA(extra: Record<string, unknown> = {}, recovery?: string) {
  const ds = freshDevice()
  const e2e = useE2E()
  expect(await e2e.setupMasterPassword(PW_OLD, recovery)).toBe(true)
  put(ds, [bookmark('x', { password: await sealed(SECRET, key()), ...extra })])
  ds._markDirty('x'); ds._newIds.add('x')
  await enqueueDirtyAsOps()
  expect(await pushFromQueue()).toBe(true)
  return { ds, e2e }
}

describe('改主密码：基本链路', () => {
  it('改密后本机与云端的密码都能用新主密码解开，旧恢复密钥仍能用来重置', async () => {
    const e = useE2E()
    const rk = e.generateRecoveryKey()
    const { ds, e2e } = await deviceA({}, rk)
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    expect(await openWith(PW_NEW, localCanary()!, ds.bookmarkMap.x.password)).toBe(SECRET)
    expect(await openWith(PW_NEW, master(), cloudPw('x'))).toBe(SECRET)
    expect(await e2e.resetWithRecoveryKey(rk, 'fake-third-pass')).toBe(true)
  })

  it('另一台设备填对新主密码跟随后，两端都能解开', async () => {
    const { ds, e2e } = await deviceA()
    const oldCanary = localCanary()
    const oldPw = ds.bookmarkMap.x.password
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    const b = freshDevice({ canary: oldCanary })
    put(b, [bookmark('x', { password: oldPw })])
    expect(await useE2E().followMasterPasswordChange(PW_OLD, PW_NEW)).toBe(true)
    expect(await openWith(PW_NEW, master(), b.bookmarkMap.x.password)).toBe(SECRET)
    expect(await openWith(PW_NEW, master(), cloudPw('x'))).toBe(SECRET)
  })
})

describe('改主密码：异常与多设备', () => {
  it('跟随时填错新主密码应当失败，不能动本机和云端的密码', async () => {
    const { ds, e2e } = await deviceA()
    const oldCanary = localCanary()
    const oldPw = ds.bookmarkMap.x.password
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    const b = freshDevice({ canary: oldCanary })
    put(b, [bookmark('x', { password: oldPw })])
    await useE2E().followMasterPasswordChange(PW_OLD, 'fake-typo-pass')
    expect(await openWith(PW_NEW, master(), cloudPw('x'))).toBe(SECRET)
  })

  it('跟随改密不应把他端较新的修改盖回旧值', async () => {
    const { ds, e2e } = await deviceA()
    const oldCanary = localCanary()
    const oldPw = ds.bookmarkMap.x.password
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    ds.updateBookmark('x', { title: 'A 改的新标题' })
    await enqueueDirtyAsOps(); await pushFromQueue()
    expect(cloud.tables.bookmarks.get('x')!.title).toBe('A 改的新标题')
    const b = freshDevice({ canary: oldCanary })
    put(b, [bookmark('x', { password: oldPw })])
    expect(await useE2E().followMasterPasswordChange(PW_OLD, PW_NEW)).toBe(true)
    expect(cloud.tables.bookmarks.get('x')!.title).toBe('A 改的新标题')
  })

  it('改密时云端校验数据没写上，之后恢复联网应自动补传', async () => {
    const { ds, e2e } = await deviceA()
    cloud.failWrite = true
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    cloud.failWrite = false
    // 重开应用：登录后的补传入口
    const canary = localCanary()
    const pw = ds.bookmarkMap.x.password
    const again = freshDevice({ canary })
    put(again, [bookmark('x', { password: pw })])
    await useE2E().ensureCloudCanarySynced()
    expect(await openWith(PW_NEW, master(), cloudPw('x'))).toBe(SECRET)
  })

  it('上述情况下选「统一到云端主密码」，不应让本机密码再也解不开', async () => {
    const { ds, e2e } = await deviceA()
    cloud.failWrite = true
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    cloud.failWrite = false
    expect(await e2e.adoptCloudCanary()).toBe(true)
    expect(await e2e.unlock(PW_OLD)).toBe(true)
    expect(await openWith(PW_OLD, localCanary()!, ds.bookmarkMap.x.password)).toBe(SECRET)
  })

  it('锁定状态下切到云端主密码，之后输入本机旧主密码能把内容找回来', async () => {
    const { ds, e2e } = await deviceA()
    const cloudCanary = structuredClone(master())
    const pw = await (async () => {
      const b = freshDevice({ user: false })
      await useE2E().setupMasterPassword(PW_NEW)
      put(b, [bookmark('y', { password: await sealed(SECRET, key()) })])
      return { canary: localCanary(), pw: b.bookmarkMap.y.password }
    })()
    void ds; void e2e
    const b = freshDevice({ canary: pw.canary })
    put(b, [bookmark('y', { password: pw.pw })])
    const m = useE2E()
    expect((await m.detectCloudCanaryMismatch()).mismatch).toBe(true)
    expect(await m.adoptCloudCanary()).toBe(true)
    expect(await m.unlock(PW_OLD)).toBe(true)
    expect(m.lostKeys.value).toBe(1)
    expect(await m.recoverLostKey('fake-wrong-pass')).toBe(false)
    expect(await m.recoverLostKey(PW_NEW)).toBe(true)
    expect(m.lostKeys.value).toBe(0)
    expect(master().canary).toBe(cloudCanary.canary)
    expect(await openWith(PW_OLD, localCanary()!, b.bookmarkMap.y.password)).toBe(SECRET)
  })

  it('另一台设备直接输新主密码解锁，也能自动跟上', async () => {
    const { ds, e2e } = await deviceA()
    const oldCanary = localCanary()
    const oldPw = ds.bookmarkMap.x.password
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    const b = freshDevice({ canary: oldCanary })
    put(b, [bookmark('x', { password: oldPw })])
    expect(await useE2E().unlock('fake-typo-pass')).toBe(false)
    expect(await useE2E().unlock(PW_NEW)).toBe(true)
    expect(localCanary()!.canary).toBe(master().canary)
    expect(await openWith(PW_NEW, localCanary()!, oldPw)).toBe(SECRET)
  })

  it('本机校验数据写失败时，改密不应报成功', async () => {
    const ds = freshDevice({ user: false })
    const e2e = useE2E()
    expect(await e2e.setupMasterPassword(PW_OLD)).toBe(true)
    put(ds, [bookmark('x', { password: await sealed(SECRET, key()) })])
    const real = localStorage.setItem
    const spy = vi.spyOn(localStorage, 'setItem').mockImplementation((k: string, v: string) => {
      if (k === 'lv_e2e_canary') throw new DOMException('quota', 'QuotaExceededError')
      real.call(localStorage, k, v)
    })
    const ok = await e2e.changeMasterPassword(PW_OLD, PW_NEW)
    spy.mockRestore()
    const c = localCanary()!
    const readable = [await openWith(PW_OLD, c, ds.bookmarkMap.x.password), await openWith(PW_NEW, c, ds.bookmarkMap.x.password)].includes(SECRET)
    expect({ ok, readable }).toEqual({ ok: false, readable: true })
  })

  it('他端改密后，仍用旧主密码解锁着的设备不应把旧密文推上云', async () => {
    const { ds, e2e } = await deviceA()
    const oldCanary = localCanary()
    const oldPw = ds.bookmarkMap.x.password
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    const b = freshDevice({ canary: oldCanary })
    put(b, [bookmark('x', { password: oldPw })])
    expect(await useE2E().unlock(PW_OLD)).toBe(true)
    b.updateBookmark('x', { password: await sealed('fake-changed-on-b', key()) })
    await enqueueDirtyAsOps(); await pushFromQueue()
    expect(await openWith(PW_NEW, master(), cloudPw('x'))).not.toBe('')
  })
})

describe('改主密码与私密空间', () => {
  it('在主页改密后，私密空间里的网站密码仍应能解开', async () => {
    const { e2e } = await deviceA()
    const { unlockVaultForTest, decryptStoredVault } = await import('../helpers/vaultTestKit.js')
    await unlockVaultForTest()
    const { useSpaceMove } = await import('../../composables/domain/useSpaceMove.js')
    await useSpaceMove().moveBookmarksToVault(['x'])
    const inVault = async () => (await decryptStoredVault(await idbGet('linkvault_vault_v1'))).bookmarks[0].password
    expect(await openWith(PW_OLD, localCanary()!, await inVault())).toBe(SECRET)
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    expect(await openWith(PW_NEW, localCanary()!, await inVault())).toBe(SECRET)
  })

  it('在私密空间里改密后，主页的网站密码仍应能解开', async () => {
    const { ds, e2e } = await deviceA()
    const { unlockVaultForTest } = await import('../helpers/vaultTestKit.js')
    await flushSaveAppData()
    await unlockVaultForTest()
    await ds.switchSpace('vault')
    expect(useUIStore().curSpace).toBe('vault')
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    await ds.switchSpace('main')
    expect(ds.bookmarkMap.x).toBeTruthy()
    expect(await openWith(PW_NEW, localCanary()!, ds.bookmarkMap.x.password)).toBe(SECRET)
  })
})

describe('首次设置 / 恢复密钥', () => {
  it('查不到云端是否已有主密码时，设置新主密码不应覆盖云端那份', async () => {
    await deviceA()
    const before = structuredClone(master())
    freshDevice()
    cloud.failRead = true
    await useE2E().setupMasterPassword('fake-other-pass')
    expect(master()).toEqual(before)
  })

  it('私密空间同理：查询失败时重新设置不应覆盖云端密钥包', async () => {
    freshDevice()
    const { useVault } = await import('../../composables/domain/useVault.js')
    expect(await useVault().setupVaultPassword(PW_OLD)).toBe(true)
    const before = structuredClone(cloud.security.vault_canary)
    freshDevice()
    cloud.failRead = true
    expect(await useVault().checkVaultStatus()).toBe(false)
    await useVault().setupVaultPassword(PW_NEW)
    expect(cloud.security.vault_canary).toEqual(before)
  })

  it('用恢复密钥重置后，原来存的网站密码仍应能解开（或至少保留旧校验数据）', async () => {
    const rk = useE2E().generateRecoveryKey()
    const { ds, e2e } = await deviceA({}, rk)
    expect(await e2e.resetWithRecoveryKey(rk, PW_NEW)).toBe(true)
    const c = localCanary()!
    const readable = await openWith(PW_NEW, c, ds.bookmarkMap.x.password) === SECRET
    expect(readable || !!c.prev_salt).toBe(true)
  })
})

describe('恢复密钥：老用户', () => {
  /** 老版本留下的校验数据：恢复密钥只能重设，取不回钥匙 */
  const legacy = (c: Record<string, unknown>) => { const { rk_pub: _a, rk_priv: _b, rk_key: _c, ...r } = c; return r }
  async function legacyDevice() {
    const rk = useE2E().generateRecoveryKey()
    const { ds } = await deviceA({}, rk)
    const pw = ds.bookmarkMap.x.password
    const canary = legacy(localCanary()!)
    cloud.security.master_canary = canary
    const again = freshDevice({ canary })
    put(again, [bookmark('x', { password: pw })])
    return { rk, ds: again, e2e: useE2E() }
  }

  it('补绑后再用恢复密钥重设，密码仍可读', async () => {
    const { rk, ds, e2e } = await legacyDevice()
    expect(await e2e.unlock(PW_OLD)).toBe(true)
    expect(e2e.recoveryState.value).toBe('unbound')
    expect(await e2e.bindRecoveryKey('AAAA-BBBB-CCCC-DDDD-EEEE-FFFF')).toBe(false)
    expect(await e2e.bindRecoveryKey(rk)).toBe(true)
    expect(e2e.recoveryState.value).toBe('bound')
    expect(await e2e.changeMasterPassword('', 'fake-middle-pass')).toBe(true)
    e2e.lock()
    expect(await e2e.resetWithRecoveryKey(rk, PW_NEW)).toBe(true)
    expect(await openWith(PW_NEW, localCanary()!, ds.bookmarkMap.x.password)).toBe(SECRET)
  })

  it('没补绑就重设：想起旧主密码后仍能找回', async () => {
    const { rk, ds, e2e } = await legacyDevice()
    expect(await e2e.resetWithRecoveryKey(rk, PW_NEW)).toBe(true)
    expect(e2e.lostKeys.value).toBe(1)
    expect(await openWith(PW_NEW, localCanary()!, ds.bookmarkMap.x.password)).toBe('')
    expect(await e2e.recoverLostKey(PW_OLD)).toBe(true)
    expect(await openWith(PW_NEW, localCanary()!, ds.bookmarkMap.x.password)).toBe(SECRET)
  })

  it('只知道旧主密码的人，打不开改密后的钥匙', async () => {
    const { e2e } = await deviceA()
    const before = structuredClone(master())
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    expect(await openWith(PW_OLD, master(), cloudPw('x'))).toBe('')
    expect(await openWith(PW_OLD, { ...master(), canary: before.canary, salt: before.salt }, cloudPw('x'))).toBe('')
  })
})

describe('解不开的旧密文不应扩大损失', () => {
  it('改密后恢复改密前的历史版本，不应把能用的密码换成解不开的', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { ds, e2e } = await deviceA()
    ds.updateBookmark('x', { title: '改密前改过一次' })
    vi.advanceTimersByTime(1000)
    vi.useRealTimers()
    expect(await e2e.changeMasterPassword(PW_OLD, PW_NEW)).toBe(true)
    const hist = JSON.parse(localStorage.getItem('lv_hist:x')!) as Array<{ id: number }>
    expect(await restoreFromHistory(hist[0].id, 'x', 'bookmark')).toBe(true)
    expect(await openWith(PW_NEW, localCanary()!, ds.bookmarkMap.x.password)).toBe(SECRET)
  })

  it('历史版本里的密码早就打不开时，恢复后保留当前能用的密码', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const { ds } = await deviceA()
    const { deriveKey } = await import('../../crypto.js')
    const good = ds.bookmarkMap.x.password
    put(ds, [bookmark('x', { title: '很早的标题', password: await sealed('x', await deriveKey('fake-ancient', new Uint8Array(32), 1000)) })])
    ds.updateBookmark('x', { title: '现在的标题', password: good })
    vi.advanceTimersByTime(1000)
    vi.useRealTimers()
    const hist = JSON.parse(localStorage.getItem('lv_hist:x')!) as Array<{ id: number }>
    expect(await restoreFromHistory(hist[0].id, 'x', 'bookmark')).toBe(true)
    expect(ds.bookmarkMap.x.title).toBe('很早的标题')
    expect(await openWith(PW_OLD, localCanary()!, ds.bookmarkMap.x.password)).toBe(SECRET)
  })

  it('密码暂时解不开时改个标题，原密文应保留而不是被清空', async () => {
    const { ds } = await deviceA()
    const { deriveKey } = await import('../../crypto.js')
    const foreign = await sealed(SECRET, await deriveKey('fake-another', new Uint8Array(32), 1000))
    put(ds, [bookmark('x', { password: foreign })])
    await openBmModal('x')
    bmForm.title = '只改标题'
    await saveBm()
    expect(ds.bookmarkMap.x.title).toBe('只改标题')
    expect(ds.bookmarkMap.x.password).toEqual(foreign)
  })
})

it('夹具自检：用户归属正确', () => { freshDevice(); expect(USER).toBeTruthy() })

describe('私密空间首次设置', () => {
  it('云端查不到时不设置，也不覆盖云端；云端已有时提示用原密码进入', async () => {
    freshDevice()
    const { useVault } = await import('../../composables/domain/useVault.js')
    const v = useVault()
    cloud.security = { vault_canary: { v: 2, canary: '他端已设' } }
    expect(await v.setupVaultPassword('fake-vault-pw', v.generateRecoveryKey())).toBe('exists')
    expect(cloud.security).toMatchObject({ vault_canary: { canary: '他端已设' } })
  })
})
