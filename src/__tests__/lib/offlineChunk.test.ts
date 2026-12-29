/**
 * offlineChunk 单测：离线且离线缓存没就绪时，不发注定失败的下载（失败会被浏览器记住），
 * 弹窗改为提示并关闭；联网或离线缓存接管后自动放行。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'
import { h, ref } from 'vue'
import { chunkReachable, isChunkBlocked, lazyModal } from '../../lib/offlineChunk.js'
import { useToastStore } from '../../stores/toast.js'

let online = true
let sw: (EventTarget & { controller: object | null }) | undefined

beforeEach(() => {
  online = true
  sw = Object.assign(new EventTarget(), { controller: null })
  vi.spyOn(navigator, 'onLine', 'get').mockImplementation(() => online)
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, get: () => sw })
})
afterEach(() => {
  vi.restoreAllMocks()
  Reflect.deleteProperty(navigator, 'serviceWorker')
})

const goOnline = async () => { online = true; window.dispatchEvent(new Event('online')); await flushPromises() }

describe('isChunkBlocked', () => {
  it('只有离线且没有 Service Worker 接管时才拦', () => {
    expect(isChunkBlocked()).toBe(false)
    online = false
    expect(isChunkBlocked()).toBe(true)
    sw!.controller = {}
    expect(isChunkBlocked()).toBe(false)
  })

  it('浏览器不支持 Service Worker 时离线照样拦', () => {
    sw = undefined
    online = false
    expect(isChunkBlocked()).toBe(true)
  })
})

describe('chunkReachable', () => {
  it('离线时等联网', async () => {
    online = false
    const done = vi.fn()
    void chunkReachable().then(done)
    await flushPromises()
    expect(done).not.toHaveBeenCalled()
    await goOnline()
    expect(done).toHaveBeenCalledTimes(1)
  })

  it('离线期间缓存装好并接管，也放行', async () => {
    online = false
    const done = vi.fn()
    void chunkReachable().then(done)
    sw!.controller = {}
    sw!.dispatchEvent(new Event('controllerchange'))
    await flushPromises()
    expect(done).toHaveBeenCalledTimes(1)
  })
})

describe('lazyModal', () => {
  const Modal = { render: () => h('div', { class: 'the-modal' }) }

  function setup() {
    const open = ref(false)
    const load = vi.fn(async () => ({ default: Modal, [Symbol.toStringTag]: 'Module' }))
    const Lazy = lazyModal(load, () => { open.value = false })
    const wrapper = mount({ render: () => (open.value ? h(Lazy) : null) })
    const show = vi.spyOn(useToastStore(), 'show')
    return { open, load, wrapper, show }
  }

  it('联网时照常打开，不提示', async () => {
    const { open, wrapper, show } = setup()
    open.value = true
    await flushPromises()
    expect(wrapper.find('.the-modal').exists()).toBe(true)
    expect(show).not.toHaveBeenCalled()
  })

  it('离线打不开：不发下载，每次点都提示并收起打开状态；联网后再点就能打开', async () => {
    const { open, load, wrapper, show } = setup()
    online = false
    for (const times of [1, 2]) {
      open.value = true
      await flushPromises()
      expect(open.value).toBe(false)
      expect(show).toHaveBeenCalledTimes(times)
    }
    expect(load).not.toHaveBeenCalled()

    await goOnline()
    // 联网后只在后台下好，不突然弹出
    expect(load).toHaveBeenCalledTimes(1)
    expect(wrapper.find('.the-modal').exists()).toBe(false)

    open.value = true
    await flushPromises()
    expect(wrapper.find('.the-modal').exists()).toBe(true)
    expect(show).toHaveBeenCalledTimes(2)
  })

  it('离线但缓存已接管：照常打开', async () => {
    const { open, wrapper, show } = setup()
    online = false
    sw!.controller = {}
    open.value = true
    await flushPromises()
    expect(wrapper.find('.the-modal').exists()).toBe(true)
    expect(show).not.toHaveBeenCalled()
  })

  it.each([
    ['抛错', async () => { throw new Error('net') }],
    ['报错被拦下、兑现为空', async () => undefined],
  ])('联网但下载失败（%s）：提示并收起，再点会重新下载', async (_n, broken) => {
    const open = ref(true)
    const load = vi.fn(async () => ({ default: Modal, [Symbol.toStringTag]: 'Module' })).mockImplementationOnce(broken as never)
    const Lazy = lazyModal(load, () => { open.value = false })
    const show = vi.spyOn(useToastStore(), 'show')
    const wrapper = mount({ render: () => (open.value ? h(Lazy) : null) }, { global: { config: { errorHandler: () => {} } } })
    await flushPromises()
    expect(open.value).toBe(false)
    expect(show).toHaveBeenCalledTimes(1)
    open.value = true
    await flushPromises()
    expect(load).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.the-modal').exists()).toBe(true)
    expect(show).toHaveBeenCalledTimes(1)
  })

  it('没在等它打开时，后台补下载失败不打扰', async () => {
    const { open, load, show } = setup()
    online = false
    open.value = true
    await flushPromises()
    show.mockClear()
    load.mockRejectedValueOnce(new Error('net'))
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    await goOnline()
    expect(load).toHaveBeenCalledTimes(1)
    expect(show).not.toHaveBeenCalled()
  })
})
