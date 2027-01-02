/**
 * SettingsFeedbackModal（自 SettingsPanel 拆出）：打开即重置表单 + 后台预解 PoW、
 * 字数不足时禁用发送并说明原因、复制邮箱后关闭。
 * 打开入口在「关于与帮助」页（只负责置 uiStore.overlays.feedback = true），
 * 重置职责随弹窗独立成组件迁入弹窗自身的 watch。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'

const cb = vi.hoisted(() => ({
  isCloudBaseBackend: vi.fn(() => true),
  getCbFnBase: vi.fn(() => 'https://test.ulink.ren'),
  invokeCbFunction: vi.fn(async () => ({ data: { ok: true }, error: null })),
  getCbAuth: vi.fn(() => null),
}))
vi.mock('../../lib/cloudbase.js', () => cb)
const pow = vi.hoisted(() => ({ solvePow: vi.fn(async () => 'nonce-1') }))
vi.mock('../../lib/pow.js', () => pow)
vi.mock('../../lib/authDriver.js', async (orig) => ({ ...await orig<object>(), getApiToken: vi.fn(async () => 'tok-1') }))
const toastMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/toast.js', () => ({ toast: toastMock, showConfirm: vi.fn() }))

const shot = vi.hoisted(() => vi.fn(async (f: File) => (f.name === 'bad' ? null : `data:image/webp;base64,${f.name}`)))
vi.mock('../../lib/feedbackImage.js', () => ({ feedbackImage: shot }))

import SettingsFeedbackModal from '../../components/shell/settings/SettingsFeedbackModal.vue'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'

const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); await nextTick() }

function mountModal() {
  return mount(SettingsFeedbackModal, {
    attachTo: document.body,
    global: { stubs: { Teleport: true, Transition: false } },
  })
}

describe('SettingsFeedbackModal', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    globalThis.fetch = vi.fn(async () => ({
      json: async () => ({ pow: { challenge: 'c', difficulty: 1, exp: 0, jti: 'j', signature: 's' } }),
    })) as unknown as typeof fetch
  })

  it('打开时清空上一次的输入，并后台预解 PoW', async () => {
    const ui = useUIStore()
    const w = mountModal()
    ui.overlays.feedback = true
    await flush()
    const textarea = w.find('textarea')
    await textarea.setValue('上一次没发出去的内容')
    await w.find('#lv-feedback-contact').setValue('me@example.com')

    // 关闭后再打开：表单应被重置
    ui.overlays.feedback = false
    await flush()
    ui.overlays.feedback = true
    await flush()
    expect((w.find('textarea').element as HTMLTextAreaElement).value).toBe('')
    expect((w.find('#lv-feedback-contact').element as HTMLInputElement).value).toBe('')
    // 每次打开都预取挑战并解题（GET /send-feedback → solvePow）
    expect(globalThis.fetch).toHaveBeenCalledWith('https://test.ulink.ren/send-feedback', { method: 'GET' })
    expect(pow.solvePow).toHaveBeenCalled()
    w.unmount()
  })

  it('字数不足 5 个：发送按钮禁用并提示原因；达到后可发送', async () => {
    const ui = useUIStore()
    const w = mountModal()
    ui.overlays.feedback = true
    await flush()
    const send = () => w.find('.modal-foot .btn-primary')

    await w.find('textarea').setValue('太短')
    expect(send().attributes('disabled')).toBeDefined()
    expect(w.find('.sp-feedback-short').exists()).toBe(true)

    await w.find('textarea').setValue('这是一条足够长的反馈')
    expect(send().attributes('disabled')).toBeUndefined()
    expect(w.find('.sp-feedback-short').exists()).toBe(false)
    w.unmount()
  })

  it('提交成功：调用 send-feedback 云函数，提示成功并关闭弹窗', async () => {
    const ui = useUIStore()
    const w = mountModal()
    ui.overlays.feedback = true
    await flush()
    await w.find('textarea').setValue('这是一条足够长的反馈')
    await w.find('.modal-foot .btn-primary').trigger('click')
    await flush()
    expect(cb.invokeCbFunction).toHaveBeenCalledWith('send-feedback', expect.objectContaining({
      message: '这是一条足够长的反馈',
    }), undefined, { token: null })
    expect(toastMock).toHaveBeenCalledWith(expect.any(String), true)
    expect(ui.overlays.feedback).toBe(false)
    w.unmount()
  })

  it('登录时带令牌提交，并告诉用户回信在哪看', async () => {
    const ui = useUIStore()
    useAuthStore().user = { id: 'u1', email: 'me@example.com' } as never
    cb.invokeCbFunction.mockResolvedValueOnce({ data: { ok: true, canReply: true }, error: null } as never)
    const w = mountModal()
    ui.overlays.feedback = true
    await flush()
    expect(w.find('.sp-feedback-hint').text()).toContain('会记下你的账号')
    await w.find('textarea').setValue('这是一条足够长的反馈')
    await w.find('.modal-foot .btn-primary').trigger('click')
    await vi.waitFor(() => expect(toastMock).toHaveBeenCalledWith(expect.stringContaining('消息与反馈'), true))
    expect(cb.invokeCbFunction).toHaveBeenCalledWith('send-feedback', expect.anything(), undefined, { token: 'tok-1' })
    w.unmount()
  })

  it('截图：登录才能加，最多 3 张，可移除；没全部传上要说清', async () => {
    const ui = useUIStore()
    const w = mountModal()
    ui.overlays.feedback = true
    await flush()
    const paste = (...names: string[]) => w.find('textarea').trigger('paste', { clipboardData: { files: names.map((n) => new File(['x'], n, { type: 'image/png' })) } })
    expect(w.find('.sp-feedback-shots').exists()).toBe(false)
    await paste('a')
    expect(toastMock).toHaveBeenLastCalledWith(expect.stringContaining('登录后'), false)
    expect(shot).not.toHaveBeenCalled()

    useAuthStore().user = { id: 'u1', email: 'me@example.com' } as never
    await flush()
    await paste('a', 'bad', 'b', 'c', 'd')
    await vi.waitFor(() => expect(w.findAll('.sp-feedback-shot')).toHaveLength(3))
    expect(toastMock).toHaveBeenLastCalledWith(expect.stringContaining('最多'), false)
    await w.find('.sp-feedback-shot button').trigger('click')
    await w.find('textarea').setValue('这是一条足够长的反馈')
    cb.invokeCbFunction.mockResolvedValueOnce({ data: { ok: true, canReply: true, images: 1 }, error: null } as never)
    await w.find('.modal-foot .btn-primary').trigger('click')
    await vi.waitFor(() => expect(toastMock).toHaveBeenLastCalledWith(expect.stringContaining('没传上'), false))
    expect(cb.invokeCbFunction).toHaveBeenCalledWith('send-feedback', expect.objectContaining({ images: ['b', 'c'] }), expect.any(AbortSignal), { token: 'tok-1' })
    w.unmount()
  })

  it('申请退款：预填订单号与账号邮箱并提交；下次普通反馈不残留', async () => {
    const ui = useUIStore()
    useAuthStore().user = { id: 'u1', email: 'me@example.com' } as never
    const w = mountModal()
    ui.refundOrderId = 'ord_test_1'
    ui.overlays.feedback = true
    await flush()
    expect(w.find('h2').text()).toBe('申请退款')
    await w.find('.modal-foot .btn-primary').trigger('click')
    await vi.waitFor(() => expect(cb.invokeCbFunction).toHaveBeenCalled())
    const [fn, body] = cb.invokeCbFunction.mock.calls[0] as unknown as [string, { message: string; contact: string }]
    expect(fn).toBe('send-feedback')
    expect(body.message).toContain('【申请退款】订单号：ord_test_1')
    expect(body.contact).toBe('me@example.com')
    await vi.waitFor(() => expect(ui.overlays.feedback).toBe(false))

    ui.overlays.feedback = true
    await flush()
    expect(w.find('h2').text()).toBe('反馈 / 建议')
    expect((w.find('textarea').element as HTMLTextAreaElement).value).toBe('')
    w.unmount()
  })
})
