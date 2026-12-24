/** 转化统计：只报事件名、按设备去重、老用户与自动化不计 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, ref } from 'vue'

const invoke = vi.hoisted(() => vi.fn(async () => ({ error: null })))
vi.mock('../../lib/cloudbase.js', async (orig) => ({ ...(await orig<object>()), invokeCbFunction: invoke }))

import { useFunnelStats } from '../../composables/useFunnelStats.js'
import { __resetDataOwnerForTest } from '../../lib/dataOwner.js'
import { markDataReady } from '../../lib/dataReady.js'
import { _setReportingOverrideForTest } from '../../lib/errorReporter.js'
import { FUNNEL_KEY, trackFunnel } from '../../lib/funnel.js'
import type { WorkspacePromptKind } from '../../lib/retentionPrompts.js'
import { useAuthStore } from '../../stores/auth.js'
import { useDataStore } from '../../stores/data.js'
import type { Bookmark } from '../../types.js'

const sent = () => (invoke.mock.calls as unknown[][]).map((c) => c[1])
const own = { id: 'mine', title: 'a', url: 'https://a.example' } as Bookmark
const setWebdriver = (v: boolean) => Object.defineProperty(navigator, 'webdriver', { value: v, configurable: true })
const prompt = ref<WorkspacePromptKind | undefined>()

async function start() {
  const w = mount(defineComponent({ setup() { useFunnelStats(() => prompt.value); return () => h('i') } }))
  markDataReady()
  await flushPromises()
  return w
}

describe('转化统计', () => {
  beforeEach(() => {
    localStorage.clear()
    setActivePinia(createPinia())
    __resetDataOwnerForTest()
    _setReportingOverrideForTest(true)
    setWebdriver(false)
    invoke.mockClear()
    prompt.value = undefined
  })

  it('访客走完各步：每步只发事件名；同一天重复不再计', async () => {
    const auth = useAuthStore()
    const data = useDataStore()
    data.bookmarks = []
    let w = await start()
    data.bookmarks = [own]
    await flushPromises()
    prompt.value = 'guestLocalSync'
    auth.authModalOpen = true
    await flushPromises()
    expect(sent()).toEqual([{ event: 'visit' }, { event: 'first_save' }, { event: 'login_prompt' }, { event: 'auth_open' }])

    w.unmount()
    auth.authModalOpen = false
    w = await start()
    auth.authModalOpen = true
    await flushPromises()
    expect(sent()).toHaveLength(4)
    w.unmount()
  })

  it('隔天来访再计一次，存书签终身只计一次', () => {
    vi.useFakeTimers({ now: new Date(2026, 11, 24, 12) })
    trackFunnel('visit'); trackFunnel('first_save')
    vi.setSystemTime(new Date(2026, 11, 25, 12))
    trackFunnel('visit'); trackFunnel('first_save')
    vi.useRealTimers()
    expect(sent()).toEqual([{ event: 'visit' }, { event: 'first_save' }, { event: 'visit' }])
  })

  it('打开时就有自建书签的不算「存下第一个书签」；导入引导不算登录提醒', async () => {
    useDataStore().bookmarks = [own]
    prompt.value = 'coldStartImport'
    const w = await start()
    expect(sent()).toEqual([{ event: 'visit' }])
    w.unmount()
  })

  it('登录过的人（数据已有归属账号）一概不计', async () => {
    localStorage.setItem('lv_data_owner', 'u1')
    __resetDataOwnerForTest()
    const w = await start()
    useAuthStore().authModalOpen = true
    await flushPromises()
    expect(sent()).toEqual([])
    w.unmount()
  })

  it('自动化浏览器不计；标记存不下时不报，避免重复计数', () => {
    setWebdriver(true)
    trackFunnel('visit')
    expect(localStorage.getItem(FUNNEL_KEY)).toBeNull()
    setWebdriver(false)
    const set = vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
    trackFunnel('visit')
    set.mockRestore()
    expect(sent()).toEqual([])
  })
})
