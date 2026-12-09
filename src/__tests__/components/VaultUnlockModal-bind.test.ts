/**
 * VaultUnlockModal-bind.test.ts — 加密 2.0「补绑恢复密钥」步骤
 *
 * 旧版校验串在首次密码解锁时升级为 v2，但拿不到恢复密钥，缺少 wrapped_rk。
 * 解锁弹窗趁密码还在，请用户补绑一次。锁定的界面契约：
 * - 需要补绑：解锁成功后不立即 emit，切到 bind 步骤，渲染恢复密钥输入框
 * - 不需要补绑：照常 emit('unlocked') + emit('close')
 * - 绑定成功：用「刚才输入的密码 + 恢复密钥」调用 bindRecoveryKey，提示成功并完成解锁
 * - 绑定失败：显示「恢复密钥不正确」，不 emit，可重试
 * - 以后再说 / 点遮罩关闭：都视为跳过，照常完成解锁（不能把已解锁的状态当成取消）
 * - 指纹解锁没有密码可用：不进入补绑步骤
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'

const unlockVaultMock = vi.hoisted(() => vi.fn())
const needsRecoveryBindingMock = vi.hoisted(() => vi.fn())
const bindRecoveryKeyMock = vi.hoisted(() => vi.fn())
const unlockWithBiometricMock = vi.hoisted(() => vi.fn())
const toastMock = vi.hoisted(() => vi.fn())

vi.mock('../../composables/domain/useVault.js', () => ({
  useVault: () => ({
    isVaultBiometricEnrolled: { value: false },
    isBiometricAvailable: () => false,
    isVaultEnabled: { value: true },
    isVaultUnlocked: { value: false },
    unlockWithBiometric: unlockWithBiometricMock,
    unlockVault: unlockVaultMock,
    lockVault: vi.fn(),
    resetVaultWithRecoveryKey: vi.fn(),
    needsRecoveryBinding: needsRecoveryBindingMock,
    bindRecoveryKey: bindRecoveryKeyMock,
    generateRecoveryKey: vi.fn(),
  }),
}))
vi.mock('../../lib/toast.js', () => ({ toast: toastMock }))
vi.mock('../../config/icons.js', () => ({
  I: { password: '<svg/>', lock: '<svg/>', eye: '<svg/>', eyeOff: '<svg/>' },
}))

import VaultUnlockModal from '../../components/modals/VaultUnlockModal.vue'

const PW = 'vault-pw-1234'
const RK = 'ABCD-EFGH-JKLM-NPQR-STUV-WXYZ'

async function flush() {
  for (let i = 0; i < 5; i++) await Promise.resolve()
  await nextTick()
}

function mountOpen() {
  return mount(VaultUnlockModal, { props: { open: true }, attachTo: document.body })
}

/** 输入密码并解锁，停在解锁后的下一个状态 */
async function unlockWithPassword(w: ReturnType<typeof mountOpen>) {
  w.vm.masterPw = PW
  await w.vm.onUnlock()
  await flush()
}

beforeEach(() => {
  setActivePinia(createPinia())
  unlockVaultMock.mockReset().mockResolvedValue(true)
  needsRecoveryBindingMock.mockReset().mockResolvedValue(true)
  bindRecoveryKeyMock.mockReset()
  unlockWithBiometricMock.mockReset()
  toastMock.mockReset()
  document.body.innerHTML = ''
})

describe('VaultUnlockModal：补绑恢复密钥步骤', () => {
  it('需要补绑：解锁成功后进入 bind 步骤，不立即 emit，渲染恢复密钥输入框', async () => {
    const w = mountOpen()
    await unlockWithPassword(w)
    expect(unlockVaultMock).toHaveBeenCalledWith(PW)
    expect(w.vm.mode).toBe('bind')
    expect(w.emitted('unlocked')).toBeFalsy()
    expect(w.find('[data-testid="lv-vault-bind-rk"]').exists()).toBe(true)
    expect(w.find('[data-testid="lv-vault-unlock-password"]').exists()).toBe(false)
    w.unmount()
  })

  it('不需要补绑：照常 emit unlocked + close', async () => {
    needsRecoveryBindingMock.mockResolvedValue(false)
    const w = mountOpen()
    await unlockWithPassword(w)
    expect(w.vm.mode).toBe('unlock')
    expect(w.emitted('unlocked')).toHaveLength(1)
    expect(w.emitted('close')).toHaveLength(1)
    w.unmount()
  })

  it('密码错误：不询问补绑，显示错误', async () => {
    unlockVaultMock.mockResolvedValue(false)
    const w = mountOpen()
    await unlockWithPassword(w)
    expect(needsRecoveryBindingMock).not.toHaveBeenCalled()
    expect(w.vm.mode).toBe('unlock')
    expect(w.vm.error).toBeTruthy()
    w.unmount()
  })

  it('绑定成功：用刚才的密码 + 恢复密钥调用 bindRecoveryKey，提示成功并完成解锁', async () => {
    bindRecoveryKeyMock.mockResolvedValue(true)
    const w = mountOpen()
    await unlockWithPassword(w)
    w.vm.recoveryKey = `  ${RK}  `
    await nextTick()
    await w.find('[data-testid="lv-vault-bind-submit"]').trigger('click')
    await flush()
    expect(bindRecoveryKeyMock).toHaveBeenCalledWith(PW, RK)
    expect(toastMock).toHaveBeenCalledWith(expect.any(String), true)
    expect(w.emitted('unlocked')).toHaveLength(1)
    expect(w.emitted('close')).toHaveLength(1)
    w.unmount()
  })

  it('绑定失败：显示错误、不 emit；改对后重试成功', async () => {
    bindRecoveryKeyMock.mockResolvedValueOnce(false).mockResolvedValueOnce(true)
    const w = mountOpen()
    await unlockWithPassword(w)
    w.vm.recoveryKey = 'WRONG-WRON-GWRO-NGWR-ONGW-RONG'
    await w.vm.onBind()
    await flush()
    expect(w.vm.error).toBeTruthy()
    expect(w.emitted('unlocked')).toBeFalsy()
    expect(w.vm.mode).toBe('bind')

    w.vm.recoveryKey = RK
    await w.vm.onBind()
    await flush()
    expect(w.emitted('unlocked')).toHaveLength(1)
    w.unmount()
  })

  it('恢复密钥为空时提交按钮禁用，onBind 不调用 bindRecoveryKey', async () => {
    const w = mountOpen()
    await unlockWithPassword(w)
    const btn = w.find('[data-testid="lv-vault-bind-submit"]')
    expect(btn.attributes('disabled')).toBeDefined()
    await w.vm.onBind()
    expect(bindRecoveryKeyMock).not.toHaveBeenCalled()
    w.unmount()
  })

  it('「以后再说」：跳过绑定，照常完成解锁', async () => {
    const w = mountOpen()
    await unlockWithPassword(w)
    const later = w.findAll('.modal-foot button').find((b) => b.attributes('data-testid') !== 'lv-vault-bind-submit')!
    await later.trigger('click')
    expect(bindRecoveryKeyMock).not.toHaveBeenCalled()
    expect(w.emitted('unlocked')).toHaveLength(1)
    expect(w.emitted('close')).toHaveLength(1)
    w.unmount()
  })

  it('bind 步骤点遮罩 / 取消：视为跳过，仍 emit unlocked（已解锁不能当成取消）', async () => {
    const w = mountOpen()
    await unlockWithPassword(w)
    w.vm.onCancel()
    expect(w.emitted('unlocked')).toHaveLength(1)
    expect(w.emitted('close')).toHaveLength(1)
    w.unmount()
  })

  it('关闭后重开：回到解锁步骤，恢复密钥与密码都已清空', async () => {
    const w = mountOpen()
    await unlockWithPassword(w)
    w.vm.recoveryKey = RK
    await w.setProps({ open: false })
    await w.setProps({ open: true })
    expect(w.vm.mode).toBe('unlock')
    expect(w.vm.recoveryKey).toBe('')
    expect(w.vm.masterPw).toBe('')
    w.unmount()
  })

  it('指纹解锁（没有密码可用）：不进入补绑步骤，直接完成解锁', async () => {
    unlockWithBiometricMock.mockResolvedValue(PW)
    const w = mountOpen()
    await w.vm.onBiometricUnlock()
    await flush()
    expect(needsRecoveryBindingMock).not.toHaveBeenCalled()
    expect(w.vm.mode).toBe('unlock')
    expect(w.emitted('unlocked')).toHaveLength(1)
    w.unmount()
  })
})
