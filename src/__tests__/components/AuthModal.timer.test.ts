/**
 * AuthModal 登录成功后的收尾（800ms 后关弹窗、核对数据归属、首次同步）。
 *
 * 2026-12-27 前：成功提示期间手动关掉弹窗会取消收尾。但此时账号已经登录，
 * 结果是登录着新账号、看着上一个账号的本机数据且不同步，直到刷新页面。现在关弹窗不影响收尾。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { mount, flushPromises } from '@vue/test-utils'
import { nextTick, reactive } from 'vue'

// 三个 composable 的 mock —— auth store 用 reactive 对象模拟 Pinia 的 ref unwrap，
// 让 `auth.authModalOpen = false` 直接写属性 + watch 能响应
const verifyOtpMock = vi.hoisted(() => vi.fn())
const sendOtpMock = vi.hoisted(() => vi.fn())
const checkE2EStatusMock = vi.hoisted(() => vi.fn())
const initialSyncMock = vi.hoisted(() => vi.fn())

// reactive 模拟 Pinia store：auth.authModalOpen 直接读写属性即触发响应式
function mkAuthState() {
  return reactive({
    user: null as { id: string } | null,
    authModalOpen: false,
    authError: null as string | null,
  })
}
let authState: ReturnType<typeof mkAuthState>

vi.mock('../../composables/domain/useAuth.js', () => ({
  useAuth: () => ({
    get user() { return authState.user },
    get authModalOpen() { return authState.authModalOpen },
    set authModalOpen(v: boolean) { authState.authModalOpen = v },
    get authError() { return authState.authError },
    set authError(v: string | null) { authState.authError = v },
    sendOtp: sendOtpMock,
    verifyOtp: verifyOtpMock,
    sendCooldownRemaining: () => 0,
    verifyLockRemaining: () => 0,
    resetVerifyState: () => { authState.authError = null },
  }),
}))
vi.mock('../../composables/domain/useCloudSync.js', () => ({
  useCloudSync: () => ({ ensureLocalOwner: async () => true, initialSync: initialSyncMock }),
}))
vi.mock('../../composables/domain/useE2E.js', () => ({
  useE2E: () => ({ checkE2EStatus: checkE2EStatusMock, isE2EEnabled: { value: false } }),
}))
vi.mock('../../config/icons.js', () => ({ I: { close: '<svg/>', mail: '<svg/>', alert: '<svg/>', listCheck: '<svg/>' } }))

import AuthModal from '../../components/modals/AuthModal.vue'

beforeEach(() => {
  authState = mkAuthState()
  verifyOtpMock.mockReset()
  sendOtpMock.mockReset()
  checkE2EStatusMock.mockReset()
  initialSyncMock.mockReset()
  verifyOtpMock.mockResolvedValue(true)
  sendOtpMock.mockResolvedValue(true)
  checkE2EStatusMock.mockResolvedValue(undefined)
  initialSyncMock.mockReturnValue(undefined)
})

async function openAndVerify(wrapper: ReturnType<typeof mount>) {
  // 打开弹窗（触发 watch→true 重置表单，step 初始 'email'）
  authState.authModalOpen = true
  await nextTick()
  // step 1 'email'：填邮箱 → 点「发送验证码」→ onSendCode 成功后 step 切到 'code'
  const emailInput = wrapper.find('#authEmailInput')
  await emailInput.setValue('a@b.com')
  const sendBtn = wrapper.findAll('button').find(b => b.text().includes('发送验证码'))
  await sendBtn?.trigger('click')
  await flushPromises()
  await nextTick()
  // step 2 'code'：填 6 位验证码 → 点「登录」→ onVerify 调 verifyOtp
  const codeInput = wrapper.find('#authCodeInput')
  await codeInput.setValue('123456')
  const verifyBtn = wrapper.findAll('button').find(b => b.text().trim() === '登录')
  await verifyBtn?.trigger('click')
  await flushPromises()
}

describe('AuthModal setTimeout 清理', () => {
  it('成功提示期间手动关闭弹窗 → 仍核对归属并首次同步，只跑一次', async () => {
    vi.useFakeTimers()
    const wrapper = mount(AuthModal)
    await openAndVerify(wrapper)
    authState.authModalOpen = false
    await nextTick()
    // SDK 登录事件可以晚于关闭弹窗
    authState.user = { id: 'ready' }
    vi.advanceTimersByTime(1000)
    await flushPromises()
    expect(checkE2EStatusMock).toHaveBeenCalledTimes(1)
    expect(initialSyncMock).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })

  it('正常登录路径不提前关 → 800ms 后回调应触发 checkE2EStatus + initialSync（无行为回归）', async () => {
    vi.useFakeTimers()
    const wrapper = mount(AuthModal)
    await openAndVerify(wrapper)
    expect(verifyOtpMock).toHaveBeenCalledWith('a@b.com', '123456')
    // SDK 登录事件晚于请求返回，成功提示期间才有账号。
    authState.user = { id: 'ready' }
    // 不关弹窗，让 timer 自然到点
    vi.advanceTimersByTime(800)
    await flushPromises()
    // 回调内 auth.authModalOpen=false（自然关）+ checkE2EStatus + initialSync
    expect(authState.authModalOpen).toBe(false)
    expect(checkE2EStatusMock).toHaveBeenCalledTimes(1)
    expect(initialSyncMock).toHaveBeenCalledTimes(1)
    vi.useRealTimers()
  })

  it('主密码检查期间切换账号，不继续旧会话的首次同步', async () => {
    vi.useFakeTimers()
    const wrapper = mount(AuthModal)
    await openAndVerify(wrapper)
    authState.user = { id: 'A' }
    checkE2EStatusMock.mockImplementationOnce(async () => { authState.user = { id: 'B' } })
    vi.advanceTimersByTime(800)
    await flushPromises()
    expect(checkE2EStatusMock).toHaveBeenCalledOnce()
    expect(initialSyncMock).not.toHaveBeenCalled()
    vi.useRealTimers()
  })

  it('组件卸载时清掉 pending timer → 卸载后 800ms 到点不触发回调', async () => {
    vi.useFakeTimers()
    const wrapper = mount(AuthModal)
    await openAndVerify(wrapper)
    // 在 timer pending 期间卸载组件（模拟 SPA 路由切走）
    wrapper.unmount()
    // 旧代码：无 onBeforeUnmount，timer 仍在跑。修复后：onBeforeUnmount 清掉
    vi.advanceTimersByTime(1000)
    await flushPromises()
    expect(checkE2EStatusMock).not.toHaveBeenCalled()
    expect(initialSyncMock).not.toHaveBeenCalled()
    vi.useRealTimers()
  })
})
