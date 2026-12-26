/**
 * persist-vault-encryption.test.ts — 私密空间加密 2.0（P1 本机静态加密）持久化契约
 *
 * 用真实 WebCrypto + 内存版 IDB，锁死：
 * - 有密钥：落盘是信封密文，不含任何明文字段；顺手删除旧版 localStorage 明文缓存
 * - 锁定 / 密钥不匹配 / 密文被篡改：loadFromIDB 抛 Vault*Error，绝不返回 null（否则上层会当空库覆盖）
 * - 旧版明文 + 有密钥：读取后立即以密文回写
 * - 锁定后的退役窗口：仍可完成最后一次落盘；丢弃后拒绝
 * 以及 lib/vaultCrypto 的包装 / AAD 绑定性质。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import * as persist from '../../stores/persist.js'
import { STORAGE_KEY_VAULT } from '../../config/constants.js'
import {
  generateVdek, wrapVdek, unwrapVdek, encryptSnapshot, decryptSnapshot, isVaultEnvelope,
  VaultLockedError, VaultKeyMismatchError, VaultDecryptError, type VaultDataKey,
} from '../../lib/vaultCrypto.js'
import {
  setVaultKey, retireVaultKey, dropRetiredVaultKey, isVaultKeyActive, __resetVaultKeyRingForTest,
} from '../../lib/vaultKeyRing.js'
import { deriveKey } from '../../crypto.js'
import type { AppData } from '../../types.js'

const mem = vi.hoisted(() => new Map<string, unknown>())
vi.mock('../../stores/storage.js', () => ({
  idbGet: vi.fn(async (k: string) => (mem.has(k) ? structuredClone(mem.get(k)) : null)),
  idbRead: vi.fn(async (k: string) => (mem.has(k) ? structuredClone(mem.get(k)) : null)),
  idbSet: vi.fn(async (k: string, v: unknown) => { mem.set(k, structuredClone(v)); return true }),
}))

const VAULT_IDB = 'linkvault_vault_v1'
const SECRET_TITLE = '绝密书签标题-ZQX'

function bm(id: string, title = SECRET_TITLE) {
  return { id, title, url: 'https://secret.example/' + id, username: '', password: '', notes: '私密备注', icon: '', categoryId: 'uncategorized', parentId: null, order: 0, useCount: 0, attributes: {}, isExpanded: false, createdAt: 1, updatedAt: 1 }
}
function data(...ids: string[]): AppData {
  return { bookmarks: ids.map((i) => bm(i)) as any, siblingGroups: [], categories: [], customAttributes: [] }
}
async function newKey(): Promise<VaultDataKey> {
  const v = await generateVdek()
  v.raw.fill(0)
  return { key: v.key, kid: v.kid }
}

beforeEach(() => {
  setActivePinia(createPinia())
  localStorage.clear()
  mem.clear()
  __resetVaultKeyRingForTest()
})

describe('persist：私密空间加密落盘', () => {
  it('有密钥时 IDB 存的是信封，序列化后不含任何明文；读回与原数据一致', async () => {
    const dk = await newKey()
    setVaultKey(dk)
    expect(await persist.saveData(data('v1', 'v2'), 'vault')).toBe(true)
    const stored = mem.get(VAULT_IDB)
    expect(isVaultEnvelope(stored)).toBe(true)
    const raw = JSON.stringify(stored)
    expect(raw).not.toContain(SECRET_TITLE)
    expect(raw).not.toContain('secret.example')
    expect(raw).not.toContain('私密备注')
    const back = await persist.loadFromIDB('vault')
    expect(back!.bookmarks.map((b) => b.id)).toEqual(['v1', 'v2'])
    expect(back!.bookmarks[0].title).toBe(SECRET_TITLE)
  })

  it('加密落盘成功后删除旧版 localStorage 明文缓存', async () => {
    localStorage.setItem(STORAGE_KEY_VAULT, JSON.stringify(data('legacy')))
    setVaultKey(await newKey())
    await persist.saveData(data('v1'), 'vault')
    expect(localStorage.getItem(STORAGE_KEY_VAULT)).toBeNull()
  })

  it('锁定态读到信封：抛 VaultLockedError（不是 null），isVaultAccessError 识别', async () => {
    setVaultKey(await newKey())
    await persist.saveData(data('v1'), 'vault')
    __resetVaultKeyRingForTest()
    const err = await persist.loadFromIDB('vault').catch((e) => e)
    expect(err).toBeInstanceOf(VaultLockedError)
    expect(persist.isVaultAccessError(err)).toBe(true)
  })

  it('换了一把密钥（kid 不同）：抛 VaultKeyMismatchError，IDB 中原密文不被改动', async () => {
    setVaultKey(await newKey())
    await persist.saveData(data('v1'), 'vault')
    const before = JSON.stringify(mem.get(VAULT_IDB))
    setVaultKey(await newKey())
    await expect(persist.loadFromIDB('vault')).rejects.toBeInstanceOf(VaultKeyMismatchError)
    expect(JSON.stringify(mem.get(VAULT_IDB))).toBe(before)
  })

  it('密文被篡改：抛 VaultDecryptError', async () => {
    setVaultKey(await newKey())
    await persist.saveData(data('v1'), 'vault')
    const env = mem.get(VAULT_IDB) as { ct: string }
    const bytes = atob(env.ct).split('')
    bytes[5] = String.fromCharCode(bytes[5].charCodeAt(0) ^ 0xff)
    env.ct = btoa(bytes.join(''))
    await expect(persist.loadFromIDB('vault')).rejects.toBeInstanceOf(VaultDecryptError)
  })

  it('旧版明文 + 有密钥：读取成功并立即以密文回写', async () => {
    mem.set(VAULT_IDB, data('old1'))
    setVaultKey(await newKey())
    const r = await persist.loadFromIDB('vault')
    expect(r!.bookmarks[0].id).toBe('old1')
    expect(isVaultEnvelope(mem.get(VAULT_IDB))).toBe(true)
    expect(JSON.stringify(mem.get(VAULT_IDB))).not.toContain(SECRET_TITLE)
  })

  it('主页读写完全不受影响（不加密）', async () => {
    setVaultKey(await newKey())
    await persist.saveData(data('m1'), 'main')
    expect(isVaultEnvelope(mem.get('linkvault_v2'))).toBe(false)
    expect((mem.get('linkvault_v2') as AppData).bookmarks[0].id).toBe('m1')
  })
})

describe('vaultKeyRing：锁定后的退役窗口', () => {
  it('锁定后仍可完成最后一次落盘；丢弃退役密钥后拒绝', async () => {
    setVaultKey(await newKey())
    retireVaultKey()
    expect(isVaultKeyActive()).toBe(false)
    expect(await persist.saveData(data('v1'), 'vault')).toBe(true)
    dropRetiredVaultKey()
    expect(await persist.saveData(data('v2'), 'vault')).toBe(false)
  })

  it('退役密钥 10 秒后自动清除', async () => {
    vi.useFakeTimers()
    try {
      setVaultKey(await newKey())
      retireVaultKey()
      vi.advanceTimersByTime(10_001)
      expect(await persist.saveData(data('v1'), 'vault')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('vaultCrypto：包装与 AAD 绑定', () => {
  const salt = new Uint8Array(32).fill(7)

  it('正确的 KEK 能解包，错误的 KEK 抛 VaultDecryptError', async () => {
    const kek = await deriveKey('pw-right', salt, 1000)
    const wrong = await deriveKey('pw-wrong', salt, 1000)
    const v = await generateVdek()
    const w = await wrapVdek(kek, v.raw, v.kid)
    const dk = await unwrapVdek(kek, w, v.kid)
    const env = await encryptSnapshot({ key: v.key, kid: v.kid }, { hello: 'x' })
    expect(await decryptSnapshot(dk, env)).toEqual({ hello: 'x' })
    await expect(unwrapVdek(wrong, w, v.kid)).rejects.toBeInstanceOf(VaultDecryptError)
  })

  it('包装体绑定 kid：挪到另一个 kid 名下无法解包', async () => {
    const kek = await deriveKey('pw', salt, 1000)
    const v = await generateVdek()
    const w = await wrapVdek(kek, v.raw, v.kid)
    await expect(unwrapVdek(kek, w, 'another-kid')).rejects.toBeInstanceOf(VaultDecryptError)
  })

  it('信封改写 kid 冒充：同一把密钥也无法解开（AAD 校验）', async () => {
    const v = await generateVdek()
    const dk = { key: v.key, kid: v.kid }
    const env = await encryptSnapshot(dk, { a: 1 })
    await expect(decryptSnapshot({ key: v.key, kid: 'forged' }, { ...env, kid: 'forged' })).rejects.toBeInstanceOf(VaultDecryptError)
  })

  it('解密错误不携带原文（固定文案）', async () => {
    const v = await generateVdek()
    const dk = { key: v.key, kid: v.kid }
    const env = await encryptSnapshot(dk, 'not-an-object')
    const bad = { ...env, ct: env.ct.slice(0, -4) + 'AAAA' }
    const err = (await decryptSnapshot(dk, bad).catch((e: unknown) => e)) as Error
    expect(err.message).toBe('私密空间数据解密失败')
  })
})
