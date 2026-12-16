/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { computed, ref } from 'vue'
import { mount, flushPromises } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'

const syncAiDataMock = vi.hoisted(() => vi.fn(async () => true))
const wipeCloudAiDataMock = vi.hoisted(() => vi.fn(async () => true))
const showConfirmMock = vi.hoisted(() => vi.fn(async () => true))
const toastMock = vi.hoisted(() => vi.fn())

vi.mock('../../composables/domain/useAiSync.js', () => ({
  syncAiData: syncAiDataMock,
  wipeCloudAiData: wipeCloudAiDataMock,
}))
vi.mock('../../lib/toast.js', () => ({
  toast: toastMock,
  showConfirm: showConfirmMock,
}))

import SettingsAiTab from '../../components/shell/settings/SettingsAiTab.vue'
import { provideSettingsContext } from '../../components/shell/settings/settingsContext.js'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'

function mountAiTab(isLoggedIn = true) {
  const pinia = createPinia()
  setActivePinia(pinia)
  const ui = useUIStore()
  useDataStore()
  const auth = { isLoggedIn, authModalOpen: false }
  const Host = {
    components: { SettingsAiTab },
    setup() {
      provideSettingsContext({
        showPurchase: ref(false),
        entService: { isPro: computed(() => false) },
        auth,
      } as never)
      return {}
    },
    template: '<SettingsAiTab />',
  }
  const wrapper = mount(Host, { global: { plugins: [pinia] } })
  return { wrapper, ui }
}

beforeEach(() => {
  localStorage.clear()
  vi.clearAllMocks()
})

describe('SettingsAiTab — 对话与记忆同步开关及清空云端', () => {
  it('切换同步开关持久化 ui.aiCloudSync，重新开启时主动触发一次同步', async () => {
    const { wrapper, ui } = mountAiTab(true)
    const toggle = wrapper.find('[data-testid="lv-ai-cloud-sync-toggle"]')
    expect(toggle.exists()).toBe(true)
    expect(ui.aiCloudSync).toBe(true)

    await toggle.trigger('click')
    expect(ui.aiCloudSync).toBe(false)
    expect(syncAiDataMock).not.toHaveBeenCalled()

    await toggle.trigger('click')
    await flushPromises()
    expect(ui.aiCloudSync).toBe(true)
    expect(syncAiDataMock).toHaveBeenCalledWith(true)
  })

  it('登录状态下点击清空云端记录二次确认后调用 wipeCloudAiData', async () => {
    const { wrapper } = mountAiTab(true)
    const wipeBtn = wrapper.find('[data-testid="lv-ai-cloud-wipe-btn"]')
    expect(wipeBtn.exists()).toBe(true)

    await wipeBtn.trigger('click')
    await flushPromises()
    expect(showConfirmMock).toHaveBeenCalledTimes(1)
    expect(wipeCloudAiDataMock).toHaveBeenCalledWith('all')
    expect(toastMock).toHaveBeenCalledWith(expect.any(String), true)
  })
})
