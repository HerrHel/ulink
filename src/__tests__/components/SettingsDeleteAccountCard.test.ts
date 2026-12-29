/** 注销卡片：先发验证码，输对才注销；输错可重输，其他失败回到第一步。 */
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({ purge: vi.fn(), ask: vi.fn(), confirm: vi.fn(async () => true), toast: vi.fn(), auth: { userEmail: 'a@b.test' } }))
vi.mock('../../composables/domain/useAccountDeletion.js', () => ({ purgeAccount: h.purge, requestPurgeCode: h.ask }))
vi.mock('../../lib/toast.js', () => ({ toast: h.toast, showConfirm: h.confirm }))
vi.mock('../../composables/domain/useEntitlement.js', async () => {
  const { ref } = await import('vue')
  return { useEntitlement: () => ({ isPaid: ref(false), expiresAt: ref(null), refresh: async () => {} }) }
})
vi.mock('../../components/shell/settings/settingsContext.js', () => ({ useSettingsContext: () => ({ auth: h.auth }) }))
import Card from '../../components/shell/settings/SettingsDeleteAccountCard.vue'

const start = '[data-testid="lv-delete-account"]'
const input = '[data-testid="lv-delete-account-code"]'
async function open() {
  const w = mount(Card)
  await w.find(start).trigger('click')
  await flushPromises()
  return w
}
beforeEach(() => {
  vi.clearAllMocks()
  h.auth.userEmail = 'a@b.test'
  h.ask.mockResolvedValue({ verificationId: 'vid' })
})

describe('注销卡片', () => {
  it('确认后只发验证码，不注销；取消确认则什么都不发', async () => {
    const w = await open()
    expect(h.ask).toHaveBeenCalledWith('a@b.test')
    expect(h.purge).not.toHaveBeenCalled()
    expect(w.text()).toContain('a@b.test')
    h.confirm.mockResolvedValueOnce(false)
    h.ask.mockClear()
    await open()
    expect(h.ask).not.toHaveBeenCalled()
  })

  it('提交时带上验证码；输错留在原处重输，其他失败回到第一步', async () => {
    const w = await open()
    await w.find(input).setValue('123456')
    h.purge.mockResolvedValueOnce({ ok: false, error: 'code_invalid' })
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(h.purge).toHaveBeenCalledWith({ email: 'a@b.test', verificationId: 'vid', code: '123456' })
    expect(w.find(input).exists()).toBe(true)
    h.purge.mockResolvedValueOnce({ ok: false, error: 'network' })
    await w.find('form').trigger('submit')
    await flushPromises()
    expect(w.find(input).exists()).toBe(false)
  })

  it('注销成功：登录账号没能当场删掉时才说还要几天', async () => {
    for (const accountPendingDeletion of [false, true]) {
      const w = await open()
      await w.find(input).setValue('123456')
      h.purge.mockResolvedValueOnce({ ok: true, dataDeleted: true, imagesComplete: true, accountPendingDeletion })
      await w.find('form').trigger('submit')
      await flushPromises()
      expect(String(h.toast.mock.lastCall![0]).includes('3 个工作日')).toBe(accountPendingDeletion)
      w.unmount()
    }
  })

  it('发送失败或账号没有邮箱：说明原因，不进入第二步', async () => {
    h.ask.mockResolvedValueOnce({ error: 'failed' })
    expect((await open()).find(input).exists()).toBe(false)
    h.auth.userEmail = ''
    h.ask.mockClear()
    await open()
    expect(h.ask).not.toHaveBeenCalled()
    expect(h.toast).toHaveBeenCalledTimes(2)
  })
})
