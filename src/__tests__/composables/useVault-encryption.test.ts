/**
 * useVault-encryption.test.ts — 私密空间加密 2.0（P1）密钥生命周期，真实 WebCrypto 端到端
 *
 * 覆盖：设置 → 解锁 / 错误密码；设置时旧明文就地加密；恢复密钥重置保留数据；
 * 旧版 v1 校验串升级（无恢复密钥包装）→ 补绑 → 重置保留数据；未补绑时重置需确认并把旧密文挪到旁路键；
 * 云端已有其他设备升级好的 v2 时沿用同一把数据密钥。
 * PBKDF2 迭代数在本文件内调低（只影响测试耗时，不影响逻辑）。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'

vi.mock('../../crypto.js', async (importOriginal) => {
  const m = await importOriginal<typeof import('../../crypto.js')>()
  return { ...m, PBKDF2_ITERATIONS: 1000 }
})

const mem = vi.hoisted(() => new Map<string, unknown>())
vi.mock('../../stores/storage.js', () => ({
  idbGet: vi.fn(async (k: string) => (mem.has(k) ? structuredClone(mem.get(k)) : null)),
  idbRead: vi.fn(async (k: string) => (mem.has(k) ? structuredClone(mem.get(k)) : null)),
  idbSet: vi.fn(async (k: string, v: unknown) => { mem.set(k, structuredClone(v)); return true }),
  localHistoryKey: vi.fn(() => 'lv_history_test'),
}))

const cloud = vi.hoisted(() => ({ user: null as { id: string } | null, canary: null as unknown, upserts: [] as unknown[] }))
vi.mock('../../composables/domain/useAuth.js', () => ({
  useAuth: () => ({ get user() { return cloud.user } }),
}))
vi.mock('../../lib/dbApi.js', () => ({
  dbFrom: () => {
    const b: any = {
      select: () => b,
      eq: () => b,
      maybeSingle: async () => ({ data: cloud.canary ? { vault_canary: cloud.canary } : null, error: null }),
      upsert: async (row: { vault_canary: unknown }) => { cloud.upserts.push(row.vault_canary); cloud.canary = row.vault_canary; return { error: null } },
    }
    return b
  },
}))
vi.mock('../../lib/errorReporter.js', () => ({ reportError: vi.fn() }))

import { useVault } from '../../composables/domain/useVault.js'
import { useVaultStore } from '../../stores/vault.js'
import * as persist from '../../stores/persist.js'
import { isVaultEnvelope } from '../../lib/vaultCrypto.js'
import { __resetVaultKeyRingForTest, isVaultKeyActive } from '../../lib/vaultKeyRing.js'
import { deriveKey, generateCanary } from '../../crypto.js'

const VAULT_IDB = 'linkvault_vault_v1'
const CANARY_KEY = 'lv_vault_canary'

function dataset(...ids: string[]) {
  return {
    bookmarks: ids.map((id) => ({ id, title: '私密-' + id, url: 'https://p.example/' + id, username: '', password: '', notes: '', icon: '', categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1 })),
    siblingGroups: [], categories: [], customAttributes: [],
  }
}

/** 按旧版（v1）代码的方式生成校验串：canary + salt + it + recovery_*，没有任何包装体 */
async function makeV1Canary(pw: string, rk: string) {
  const salt = crypto.getRandomValues(new Uint8Array(32))
  const key = await deriveKey(pw, salt, 1000)
  const rkSalt = crypto.getRandomValues(new Uint8Array(32))
  const rkKey = await deriveKey(rk.replace(/-/g, '').toUpperCase(), rkSalt, 1000)
  return {
    canary: await generateCanary(key), salt: Array.from(salt), it: 1000,
    recovery_canary: await generateCanary(rkKey), recovery_salt: Array.from(rkSalt), recovery_it: 1000,
  }
}

function lockAndForget() {
  useVaultStore().lock()
  __resetVaultKeyRingForTest()
}

async function readVaultIds(): Promise<string[]> {
  const d = await persist.loadFromIDB('vault')
  return (d?.bookmarks ?? []).map((b) => b.id)
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  mem.clear()
  cloud.user = null
  cloud.canary = null
  cloud.upserts.length = 0
  __resetVaultKeyRingForTest()
})

describe('useVault 加密 2.0：设置与解锁', () => {
  it('另一设备恢复改密后可用新密码解开原有本机密文', async () => {
    cloud.user = { id: 'vault-user' }
    const vault = useVault()
    const rk = vault.generateRecoveryKey()
    expect(await vault.setupVaultPassword('old-password', rk)).toBe(true)
    await persist.saveData(dataset('original') as any, 'vault')
    const stale = localStorage.getItem(CANARY_KEY)!
    expect(await vault.resetVaultWithRecoveryKey(rk, 'new-password')).toBe(true)
    lockAndForget()
    localStorage.setItem(CANARY_KEY, stale)
    expect(await vault.unlockVault('new-password')).toBe(true)
    expect(await readVaultIds()).toEqual(['original'])
    expect(JSON.parse(localStorage.getItem(CANARY_KEY)!)).toEqual(cloud.canary)
  })

  it('设置后写 v2 校验串（含两份包装）；锁定后正确密码能解锁，错误密码不能', async () => {
    const vault = useVault()
    const rk = vault.generateRecoveryKey()
    expect(await vault.setupVaultPassword('pw-12345678', rk)).toBe(true)
    const c = JSON.parse(localStorage.getItem(CANARY_KEY)!)
    expect(c.v).toBe(2)
    expect(c.wrapped_pw && c.wrapped_rk && c.kid).toBeTruthy()

    await persist.saveData(dataset('a') as any, 'vault')
    lockAndForget()
    expect(await vault.unlockVault('wrong-password')).toBe(false)
    expect(isVaultKeyActive()).toBe(false)
    expect(await vault.unlockVault('pw-12345678')).toBe(true)
    expect(await readVaultIds()).toEqual(['a'])
  })

  it('设置时把旧版明文私密数据就地加密', async () => {
    mem.set(VAULT_IDB, dataset('legacy'))
    const vault = useVault()
    expect(await vault.setupVaultPassword('pw-12345678', vault.generateRecoveryKey())).toBe(true)
    expect(isVaultEnvelope(mem.get(VAULT_IDB))).toBe(true)
    expect(JSON.stringify(mem.get(VAULT_IDB))).not.toContain('私密-legacy')
    expect(await readVaultIds()).toEqual(['legacy'])
  })

  it('旧版 localStorage 明文缓存在设置时迁入 IDB 密文并删除', async () => {
    localStorage.setItem('linkvault_vault_v1', JSON.stringify(dataset('ls-only')))
    const vault = useVault()
    await vault.setupVaultPassword('pw-12345678', vault.generateRecoveryKey())
    expect(localStorage.getItem('linkvault_vault_v1')).toBeNull()
    expect(isVaultEnvelope(mem.get(VAULT_IDB))).toBe(true)
    expect(await readVaultIds()).toEqual(['ls-only'])
  })
})

describe('useVault 加密 2.0：恢复密钥重置保留数据', () => {
  it('v2：用恢复密钥换新密码后，原有私密数据仍可读；旧密码失效', async () => {
    const vault = useVault()
    const rk = vault.generateRecoveryKey()
    await vault.setupVaultPassword('old-password', rk)
    await persist.saveData(dataset('keep1', 'keep2') as any, 'vault')
    lockAndForget()

    // 粘贴时常带上空格、换行，小写也认
    expect(await vault.resetVaultWithRecoveryKey(` ${rk.toLowerCase().replace(/-/g, ' - ')}\n`, 'new-password')).toBe(true)
    expect(await readVaultIds()).toEqual(['keep1', 'keep2'])
    lockAndForget()
    expect(await vault.unlockVault('old-password')).toBe(false)
    expect(await vault.unlockVault('new-password')).toBe(true)
    expect(await readVaultIds()).toEqual(['keep1', 'keep2'])
  })

  it('错误的恢复密钥：重置失败，数据与校验串都不变', async () => {
    const vault = useVault()
    await vault.setupVaultPassword('pw-12345678', vault.generateRecoveryKey())
    await persist.saveData(dataset('x') as any, 'vault')
    const before = localStorage.getItem(CANARY_KEY)
    lockAndForget()
    expect(await vault.resetVaultWithRecoveryKey('AAAA-BBBB-CCCC-DDDD-EEEE-FFFF', 'new-password')).toBe(false)
    expect(localStorage.getItem(CANARY_KEY)).toBe(before)
  })
})

describe('useVault 加密 2.0：旧版 v1 校验串升级', () => {
  it('首次解锁升级为 v2 并加密明文数据；需补绑恢复密钥；补绑后重置保留数据', async () => {
    const rk = 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ'
    localStorage.setItem(CANARY_KEY, JSON.stringify(await makeV1Canary('legacy-pw', rk)))
    mem.set(VAULT_IDB, dataset('old'))
    const vault = useVault()

    expect(await vault.unlockVault('legacy-pw')).toBe(true)
    const c = JSON.parse(localStorage.getItem(CANARY_KEY)!)
    expect(c.v).toBe(2)
    expect(c.wrapped_rk).toBeUndefined()
    expect(isVaultEnvelope(mem.get(VAULT_IDB))).toBe(true)
    expect(await vault.needsRecoveryBinding()).toBe(true)

    expect(await vault.bindRecoveryKey('legacy-pw', 'WRONG-WRON-GWRO-NGWR-ONGW-RONG')).toBe(false)
    expect(await vault.bindRecoveryKey('legacy-pw', rk)).toBe(true)
    expect(await vault.needsRecoveryBinding()).toBe(false)

    lockAndForget()
    expect(await vault.resetVaultWithRecoveryKey(rk, 'brand-new-pw')).toBe(true)
    expect(await readVaultIds()).toEqual(['old'])
  })

  it('未补绑就用恢复密钥重置：先要求确认；确认后旧密文挪到旁路键保留，新私密空间为空', async () => {
    const rk = 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ'
    localStorage.setItem(CANARY_KEY, JSON.stringify(await makeV1Canary('legacy-pw', rk)))
    mem.set(VAULT_IDB, dataset('old'))
    const vault = useVault()
    await vault.unlockVault('legacy-pw')
    const oldEnvelope = JSON.stringify(mem.get(VAULT_IDB))
    lockAndForget()

    expect(await vault.resetVaultWithRecoveryKey(rk, 'brand-new-pw')).toBe('needs_data_loss_confirm')
    expect(JSON.stringify(mem.get(VAULT_IDB))).toBe(oldEnvelope)

    expect(await vault.resetVaultWithRecoveryKey(rk, 'brand-new-pw', { acceptDataLoss: true })).toBe(true)
    const orphanKey = [...mem.keys()].find((k) => k.startsWith(VAULT_IDB + '.orphan.'))
    expect(orphanKey).toBeTruthy()
    expect(JSON.stringify(mem.get(orphanKey!))).toBe(oldEnvelope)
    expect(await readVaultIds()).toEqual([])
  })

  it('云端已有其他设备升级好的 v2（同一密码）：沿用云端数据密钥，两台设备 kid 一致', async () => {
    cloud.user = { id: 'u1' }
    // 设备 A：设置 v2，校验串上云
    const vaultA = useVault()
    await vaultA.setupVaultPassword('shared-pw', vaultA.generateRecoveryKey())
    const cloudV2 = cloud.canary as { kid: string; salt: number[]; it: number; canary: string }
    expect(cloudV2 && cloudV2.kid).toBeTruthy()

    // 设备 B：本地还是同一密码的 v1 校验串 + 明文数据
    lockAndForget()
    localStorage.clear()
    mem.clear()
    const salt = new Uint8Array(cloudV2.salt)
    const key = await deriveKey('shared-pw', salt, cloudV2.it)
    localStorage.setItem(CANARY_KEY, JSON.stringify({ canary: await generateCanary(key), salt: cloudV2.salt, it: cloudV2.it }))
    mem.set(VAULT_IDB, dataset('on-b'))

    expect(await useVault().unlockVault('shared-pw')).toBe(true)
    expect(JSON.parse(localStorage.getItem(CANARY_KEY)!).kid).toBe(cloudV2.kid)
    expect((mem.get(VAULT_IDB) as { kid: string }).kid).toBe(cloudV2.kid)
    expect(await readVaultIds()).toEqual(['on-b'])
  })
})
