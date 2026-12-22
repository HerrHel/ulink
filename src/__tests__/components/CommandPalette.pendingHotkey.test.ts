/**
 * 命令面板是懒加载分包：挂载前按的 Ctrl+K 要记下来补开，且不该在用户转去做别的事后突然弹出。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import CommandPalette from '../../components/overlays/CommandPalette.vue'
import { _onGlobalKeydown, PALETTE_PENDING_MS } from '../../composables/interaction/useKeyboardOps.js'
import { useUIStore } from '../../stores/ui.js'

let w: VueWrapper | null = null

function press(key: string, init: KeyboardEventInit = {}) {
  const e = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init })
  document.dispatchEvent(e)
  return e
}
const ctrlK = (init: KeyboardEventInit = {}) => press('k', { ctrlKey: true, ...init })
async function opened() {
  w = mount(CommandPalette, { attachTo: document.body })
  await nextTick()
  return w.find('.cmd-mask').classes('open')
}

describe('命令面板挂载前的 Ctrl+K', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.useFakeTimers({ toFake: ['Date'] })
    document.addEventListener('keydown', _onGlobalKeydown)
  })
  afterEach(() => {
    w?.unmount()
    w = null
    document.removeEventListener('keydown', _onGlobalKeydown)
    vi.useRealTimers()
  })

  it('没按过：挂载后不打开', async () => {
    expect(await opened()).toBe(false)
  })

  it('按过：拦下浏览器默认行为，挂载后自动打开；按住不放不算第二次', async () => {
    expect(ctrlK().defaultPrevented).toBe(true)
    ctrlK({ repeat: true })
    expect(await opened()).toBe(true)
    // 挂载后只由面板处理：一次按键只切换一次
    ctrlK()
    await nextTick()
    expect(w!.find('.cmd-mask').classes('open')).toBe(false)
  })

  it.each([
    ['再按一次', () => { ctrlK() }],
    ['按 Esc', () => { press('Escape') }],
    ['点了别处', () => { document.body.dispatchEvent(new Event('pointerdown', { bubbles: true })) }],
    ['等太久', () => { vi.setSystemTime(Date.now() + PALETTE_PENDING_MS + 1) }],
  ])('%s：作废，挂载后不打开', async (_name, cancel) => {
    ctrlK()
    cancel()
    expect(await opened()).toBe(false)
  })

  it('分享只读态不渲染面板，不接管按键', () => {
    useUIStore().shareMode = true as never
    expect(ctrlK().defaultPrevented).toBe(false)
  })
})
