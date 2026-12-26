/**
 * 解锁途中取消只影响当前标签页（2026-12-26）：
 * 真实弹窗 + 真实加解密 + 真实跨标签页通道，另一端点扮演「另一个标签页」。全部假数据。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'

const hook = vi.hoisted(() => ({ bio: '', beforeBind: null as null | (() => Promise<void>) }))
vi.mock('../../composables/domain/useVault.js', async (orig) => {
  const m = await orig<typeof import('../../composables/domain/useVault.js')>()
  return {
    ...m,
    useVault: () => {
      const v = m.useVault()
      return {
        ...v, isBiometricAvailable: () => !!hook.bio, unlockWithBiometric: async () => hook.bio,
        needsRecoveryBinding: async () => { await hook.beforeBind?.(); return v.needsRecoveryBinding() },
      }
    },
  }
})
vi.mock('../../composables/domain/useE2E.js', async (orig) => {
  const m = await orig<typeof import('../../composables/domain/useE2E.js')>()
  return { ...m, useE2E: () => ({ ...m.useE2E(), isBiometricAvailable: () => !!hook.bio, unlockWithBiometric: async () => hook.bio }) }
})
import E2EUnlockModal from '../../components/modals/E2EUnlockModal.vue'
import VaultUnlockModal from '../../components/modals/VaultUnlockModal.vue'
import { useE2E } from '../../composables/domain/useE2E.js'
import { useVault } from '../../composables/domain/useVault.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useVaultStore } from '../../stores/vault.js'
import { __resetCrossInstanceForTest } from '../../lib/crossInstance.js'

const PW = 'fake-cancel-pw-1'
const wait = (ms: number) => new Promise(r => setTimeout(r, ms))
let otherTab: BroadcastChannel
let heard: string[]
let w: VueWrapper | null = null

beforeEach(() => {
  hook.bio = ''; hook.beforeBind = null; heard = []
  otherTab = new BroadcastChannel('linkvault-data')
  otherTab.onmessage = (e) => { if (e.data?.type === 'locked') heard.push(e.data.target) }
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})
afterEach(() => { w?.unmount(); w = null; otherTab.close(); __resetCrossInstanceForTest(); vi.restoreAllMocks() })

const cases = [
  { name: 'vault' as const, modal: VaultUnlockModal, submit: 'lv-vault-unlock-submit', store: () => useVaultStore(),
    unlocked: () => useVaultStore().isVaultUnlocked, setup: () => useVault().setupVaultPassword(PW), lock: () => useVault().lockVault() },
  { name: 'e2e' as const, modal: E2EUnlockModal, submit: 'lv-e2e-unlock-submit', store: () => useE2EStore(),
    unlocked: () => useE2EStore().isUnlocked, setup: () => useE2E().setupMasterPassword(PW), lock: () => useE2E().lock() },
]

describe.each(cases)('$name：解锁途中取消', (c) => {
  /** 已设置密码、当前锁定、弹窗开着；等到底层真的解锁成功的那一刻才算走到取消分支 */
  async function start(viaBio: boolean) {
    expect(await c.setup()).toBe(true)
    c.store().lock()
    if (viaBio) { hook.bio = PW; c.store().setBiometricEnrolled(true) }
    const lock = vi.spyOn(c.store(), 'lock')
    const opened = vi.spyOn(c.store(), 'setUnlocked')
    w = mount(c.modal as never, { props: { open: false } as never })
    await w.setProps({ open: true } as never)
    if (!viaBio) {
      ;(w.vm as unknown as { masterPw: string }).masterPw = PW
      await flushPromises()
      void w.find(`[data-testid="${c.submit}"]`).trigger('click')
    }
    await wait(5)
    return { lock, opened }
  }

  it.each([['密码', false], ['指纹', true]])('%s：当前页锁回去，不通知其他标签页', async (_n, viaBio) => {
    const { lock, opened } = await start(viaBio as boolean)
    await w!.setProps({ open: false } as never)
    await vi.waitFor(() => expect(lock).toHaveBeenCalled(), { timeout: 8000 })
    await wait(30)
    expect(opened).toHaveBeenCalledWith(true)
    expect(c.unlocked()).toBe(false)
    expect(w!.emitted('unlocked')).toBeUndefined()
    expect(heard).toEqual([])
  })

  it('用户主动点锁定，其他标签页仍然一起锁', async () => {
    expect(await c.setup()).toBe(true)
    c.lock()
    await vi.waitFor(() => expect(heard).toEqual([c.name]))
  })
})

it('私密空间：密码已通过、正在检查恢复密钥时取消，也要锁回去', async () => {
  expect(await useVault().setupVaultPassword(PW)).toBe(true)
  useVaultStore().lock()
  let release!: () => void
  const reached = new Promise<void>((ok) => { hook.beforeBind = () => { ok(); return new Promise<void>(r => { release = r }) } })
  w = mount(VaultUnlockModal, { props: { open: false } })
  await w.setProps({ open: true })
  ;(w.vm as unknown as { masterPw: string }).masterPw = PW
  await flushPromises()
  void w.find('[data-testid="lv-vault-unlock-submit"]').trigger('click')
  await reached
  await w.setProps({ open: false })
  release(); await wait(30)
  expect(useVaultStore().isVaultUnlocked).toBe(false)
  expect(w.emitted('unlocked')).toBeUndefined()
  expect(heard).toEqual([])
})
