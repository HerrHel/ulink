/**
 * useSpaceMove-locked.test.ts — 加密 2.0 下「移入私密空间」的锁定 / 失败路径
 *
 * 私密数据需要密钥才能读写。核心不变量：**私密空间写入成功之前，主页数据一条都不能删。**
 * - 锁定态：弹解锁框（不切空间）；取消 → 主页原样；解锁 → 移入成功后立即重新锁上
 * - 未设置私密空间密码：引导设置，主页原样
 * - 加密落盘失败（IDB 写失败）：主页原样
 */
import { describe, it, expect, beforeEach, beforeAll, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useVaultStore } from '../../stores/vault.js'
import { useSpaceMove } from '../../composables/domain/useSpaceMove.js'
import { preloadSearchLibs } from '../../lib/search.js'
import { isVaultKeyActive, __resetVaultKeyRingForTest } from '../../lib/vaultKeyRing.js'
import { generateVdek } from '../../lib/vaultCrypto.js'
import { VAULT_IDB_KEY } from '../helpers/vaultTestKit.js'

const _mem = vi.hoisted(() => new Map<string, unknown>())
const _idbFail = vi.hoisted(() => ({ on: false }))
vi.mock('../../stores/storage.js', () => ({
  idbGet: vi.fn(async (k: string) => (_mem.has(k) ? structuredClone(_mem.get(k)) : null)),
  idbRead: vi.fn(async (k: string) => (_mem.has(k) ? structuredClone(_mem.get(k)) : null)),
  idbSet: vi.fn(async (k: string, v: unknown) => { if (_idbFail.on) return false; _mem.set(k, structuredClone(v)); return true }),
  localHistoryKey: vi.fn(() => 'lv_history_test'),
}))
vi.mock('../../composables/domain/useAuth.js', () => ({ useAuth: () => ({ user: null }) }))

beforeAll(async () => { await preloadSearchLibs() })

let ds: ReturnType<typeof useDataStore>
let ui: ReturnType<typeof useUIStore>
let vs: ReturnType<typeof useVaultStore>

beforeEach(() => {
  setActivePinia(createPinia())
  _mem.clear()
  _idbFail.on = false
  localStorage.clear()
  __resetVaultKeyRingForTest()
  ds = useDataStore()
  ui = useUIStore()
  vs = useVaultStore()
  ds.addBookmark({ id: 'b1', title: '要移走的', url: 'https://x.test', categoryId: 'all' } as any)
  ds._syncMaps()
})

/** 已设置私密空间密码但处于锁定态（本地有校验串即视为已启用） */
function enabledButLocked() {
  localStorage.setItem('lv_vault_canary', JSON.stringify({ canary: 'c', salt: [1], it: 1 }))
  vs.setEnabled(true)
}

/** 模拟用户在解锁框里解锁成功：装上密钥并交还给等待方 */
async function userUnlocks() {
  const v = await generateVdek()
  v.raw.fill(0)
  vs.setKey({ key: v.key, kid: v.kid })
  vs.setUnlocked(true)
  vs.settlePendingUnlock(true)
}

describe('移入私密空间：锁定态', () => {
  it('弹解锁框且不切空间；用户取消 → 主页数据原样、私密空间未写入', async () => {
    enabledButLocked()
    const p = useSpaceMove().moveBookmarksToVault(['b1'])
    await vi.waitFor(() => expect(ui.modals.vaultUnlock).toBe(true))
    vs.settlePendingUnlock(false)
    await p
    expect(ds.bookmarkMap['b1']).toBeDefined()
    expect(_mem.has(VAULT_IDB_KEY)).toBe(false)
    expect(ui.curSpace).toBe('main')
  })

  it('用户解锁 → 移入成功，随后立刻重新锁上（不因一次移动保持解锁）', async () => {
    enabledButLocked()
    const p = useSpaceMove().moveBookmarksToVault(['b1'])
    await vi.waitFor(() => expect(ui.modals.vaultUnlock).toBe(true))
    await userUnlocks()
    await p
    expect(ds.bookmarkMap['b1']).toBeUndefined()
    expect(_mem.has(VAULT_IDB_KEY)).toBe(true)
    expect(isVaultKeyActive()).toBe(false)
    expect(vs.isVaultUnlocked).toBe(false)
    expect(ui.curSpace).toBe('main')
  })

  it('本来就已解锁：直接移入，移入后保持解锁', async () => {
    enabledButLocked()
    await userUnlocks()
    await useSpaceMove().moveBookmarksToVault(['b1'])
    expect(ds.bookmarkMap['b1']).toBeUndefined()
    expect(isVaultKeyActive()).toBe(true)
    expect(ui.modals.vaultUnlock).toBe(false)
  })
})

describe('移入私密空间：未设置 / 写入失败', () => {
  it('未设置私密空间密码：打开设置框，主页数据原样', async () => {
    await useSpaceMove().moveBookmarksToVault(['b1'])
    expect(ui.modals.vaultSetup).toBe(true)
    expect(ds.bookmarkMap['b1']).toBeDefined()
    expect(_mem.has(VAULT_IDB_KEY)).toBe(false)
  })

  it('加密落盘失败（IDB 写失败）：主页数据原样', async () => {
    enabledButLocked()
    await userUnlocks()
    _idbFail.on = true
    await useSpaceMove().moveBookmarksToVault(['b1'])
    expect(ds.bookmarkMap['b1']).toBeDefined()
  })
})
