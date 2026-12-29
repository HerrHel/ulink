import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createApp, h, ref } from 'vue'
import { useRotatingPlaceholder } from '../../composables/ui/useRotatingPlaceholder.js'

describe('useRotatingPlaceholder', () => {
  it('只在可见、可用且空闲时运行一个轮播定时器', () => {
    const enabled = ref(false), isFocused = ref(false), hasContent = ref(false)
    const state = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible')
    const app = createApp({
      setup() {
        useRotatingPlaceholder({ enabled, isFocused, hasContent })
        return () => h('div')
      },
    })
    app.mount(document.createElement('div'))
    try {
      expect(vi.getTimerCount()).toBe(0)
      enabled.value = true
      expect(vi.getTimerCount()).toBe(1)
      for (const flag of [isFocused, hasContent]) {
        flag.value = true
        expect(vi.getTimerCount()).toBe(0)
        flag.value = false
        expect(vi.getTimerCount()).toBe(1)
      }
      state.mockReturnValue('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      expect(vi.getTimerCount()).toBe(0)
      state.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      expect(vi.getTimerCount()).toBe(1)
    } finally {
      app.unmount()
    }
    expect(vi.getTimerCount()).toBe(0)
  })

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
  })

  it('初始返回首条技巧文案', () => {
    const { currentPlaceholder, currentIndex } = useRotatingPlaceholder()
    expect(currentIndex.value).toBe(0)
    expect(currentPlaceholder.value).toContain('视频')
  })

  it('按时间间隔自动轮播下一条', () => {
    const { currentPlaceholder, currentIndex } = useRotatingPlaceholder({ intervalMs: 3000 })
    expect(currentIndex.value).toBe(0)

    vi.advanceTimersByTime(3000)
    expect(currentIndex.value).toBe(1)
    expect(currentPlaceholder.value).toContain('向与链提问')

    vi.advanceTimersByTime(3000)
    expect(currentIndex.value).toBe(2)

    vi.advanceTimersByTime(3000)
    expect(currentIndex.value).toBe(3)

    // 循环回到 0
    vi.advanceTimersByTime(3000)
    expect(currentIndex.value).toBe(0)
  })

  it('聚焦或已有输入时暂停轮播', () => {
    const isFocused = ref(false)
    const hasContent = ref(false)
    const { currentIndex } = useRotatingPlaceholder({ isFocused, hasContent, intervalMs: 3000 })

    expect(currentIndex.value).toBe(0)

    // 获得焦点时，定时器触发不递增
    isFocused.value = true
    vi.advanceTimersByTime(6000)
    expect(currentIndex.value).toBe(0)

    // 失去焦点，恢复递增
    isFocused.value = false
    vi.advanceTimersByTime(3000)
    expect(currentIndex.value).toBe(1)

    // 有输入时，再次暂停递增
    hasContent.value = true
    vi.advanceTimersByTime(6000)
    expect(currentIndex.value).toBe(1)
  })
})
