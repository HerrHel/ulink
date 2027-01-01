/**
 * useVirtualScroll — 按行开窗的虚拟滚动
 *
 * jsdom 没有真实布局，这里用一套假布局驱动：普通卡 82px、高卡片 282px、间距 8px，
 * 列数由 layout.cols 决定；真实浏览器里的排版由 e2e/virtual-list.spec.ts 覆盖。
 * rAF 推入队列手动执行，用来断言滚动与尺寸变化的合并。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { ref, defineComponent, h, nextTick } from 'vue'
import { mount } from '@vue/test-utils'
import { useVirtualScroll } from '../../composables/useVirtualScroll.js'

interface Item { data: { id: string } }

const PLAIN = 82
const TALL = 282
const GAP = 8
const STRIDE = PLAIN + GAP
const EXTRA = TALL - PLAIN

const layout = { cols: 1, listTop: 0, visible: true, rowHeight: null as null | ((id: number) => number) }
let rafId = 0
const rafQueue = new Map<number, () => void>()
let resizeCb: (() => void) | null = null
let observed = new Set<Element>()

class MockRO {
  constructor(cb: () => void) { resizeCb = cb }
  observe(el: Element) { observed.add(el) }
  unobserve(el: Element) { observed.delete(el) }
  disconnect() { observed = new Set() }
}

function flushRaf() {
  while (rafQueue.size > 0) {
    const [id, cb] = rafQueue.entries().next().value as [number, () => void]
    rafQueue.delete(id)
    cb()
  }
}

const makeItems = (n: number): Item[] => Array.from({ length: n }, (_, i) => ({ data: { id: 'b' + i } }))
const panel = () => document.getElementById('panelContent') as HTMLElement

async function scrollTo(y: number) {
  panel().scrollTop = y
  panel().dispatchEvent(new Event('scroll'))
  flushRaf()
  await nextTick()
}

let unmount: (() => void) | null = null

async function setup(opts: { n?: number; tall?: string[]; enabled?: boolean; vary?: boolean } = {}) {
  const items = ref(makeItems(opts.n ?? 500))
  const tall = ref<string[]>(opts.tall ?? [])
  const enabled = ref(opts.enabled ?? true)
  let vs!: ReturnType<typeof useVirtualScroll<Item>>
  const w = mount(defineComponent({
    setup() {
      const listRef = ref<HTMLElement | null>(null)
      vs = useVirtualScroll<Item>(items, {
        enabled,
        listRef,
        isTall: it => tall.value.includes(it.data.id),
        varyRows: ref(!!opts.vary),
        overscan: 180,
      })
      return () => h('div', { class: 'grid' }, [
        h('div', { ref: listRef, class: 'inner' }, vs.visibleItems.value.map(it =>
          h('div', { key: it.data.id, 'data-id': it.data.id, class: ['cell', tall.value.includes(it.data.id) && 'card-expanded'] }))),
      ])
    },
  }), { attachTo: panel() ?? document.body })
  unmount = () => w.unmount()
  await nextTick()
  return { vs, items, tall, enabled, ids: () => vs.visibleItems.value.map(it => it.data.id) }
}

beforeEach(() => {
  Object.assign(layout, { cols: 1, listTop: 0, visible: true, rowHeight: null })
  rafId = 0
  rafQueue.clear()
  observed = new Set()
  document.body.innerHTML = '<div id="panelContent"></div>'
  Object.defineProperty(panel(), 'clientHeight', { value: 600, configurable: true })
  vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb: FrameRequestCallback) => {
    rafQueue.set(++rafId, () => cb(0))
    return rafId
  })
  vi.spyOn(window, 'cancelAnimationFrame').mockImplementation((id: number) => { rafQueue.delete(id) })
  vi.stubGlobal('ResizeObserver', MockRO)

  const rowOf = (el: Element) => Math.floor(Array.from(el.parentElement!.children).indexOf(el) / layout.cols)
  vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockImplementation(() => (layout.visible ? 100 : 0))
  vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get').mockImplementation(function (this: HTMLElement) { return rowOf(this) * 1000 })
  vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
    return { top: this.classList.contains('grid') ? layout.listTop - panel().scrollTop : 0 } as DOMRect
  })
  vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element) => {
    if (el.classList.contains('inner')) {
      return { display: layout.cols > 1 ? 'grid' : 'flex', gridTemplateColumns: Array(layout.cols).fill('300px').join(' '), rowGap: GAP + 'px' } as CSSStyleDeclaration
    }
    // 同一行里有高卡片时，普通卡片被拉到一样高
    const mates = Array.from(el.parentElement!.children).filter(c => rowOf(c) === rowOf(el))
    if (layout.rowHeight) return { height: layout.rowHeight(Math.min(...mates.map(c => Number((c as HTMLElement).dataset.id!.slice(1))))) + 'px' } as CSSStyleDeclaration
    return { height: (mates.some(c => c.classList.contains('card-expanded')) ? TALL : PLAIN) + 'px' } as CSSStyleDeclaration
  })
})

afterEach(() => {
  unmount?.()
  unmount = null
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

describe('useVirtualScroll 行距与列数取自实际布局', () => {
  it('单列：按卡片高度 + 间距计算总高，只渲染视口附近的条目', async () => {
    const { vs } = await setup()
    expect(vs.totalHeight.value).toBe(500 * STRIDE)
    expect(vs.startIndex.value).toBe(0)
    expect(vs.endIndex.value).toBe(Math.floor((600 + 180) / STRIDE) + 1)
    expect(vs.padTop.value).toBe(0)
  })

  it('多列：总高按行计，起点始终落在整行开头', async () => {
    layout.cols = 3
    const { vs } = await setup({ n: 500 })
    expect(vs.columns.value).toBe(3)
    expect(vs.totalHeight.value).toBe(167 * STRIDE)
    await scrollTo(5000)
    expect(vs.startIndex.value % 3).toBe(0)
    expect(vs.padTop.value).toBe((vs.startIndex.value / 3) * STRIDE)
  })

  it('任意滚动位置：上占位 + 已渲染行 + 下占位 = 总高', async () => {
    const { vs } = await setup()
    for (const y of [0, 1234, 20000, 44400]) {
      await scrollTo(y)
      const rendered = (vs.endIndex.value - vs.startIndex.value) * STRIDE
      expect(vs.padTop.value + rendered + vs.padBottom.value).toBe(vs.totalHeight.value)
    }
    expect(vs.endIndex.value).toBe(500)
  })

  it('列表上方有横幅时扣除列表起点', async () => {
    layout.listTop = 900
    const { vs } = await setup()
    await scrollTo(900 + 180 + STRIDE * 10)
    expect(vs.startIndex.value).toBe(10)
  })

  it('面板隐藏量不到尺寸时沿用上次的行距', async () => {
    const { vs } = await setup()
    layout.visible = false
    resizeCb!()
    flushRaf()
    expect(vs.totalHeight.value).toBe(500 * STRIDE)
  })

  it('尺寸变化合并到下一帧重新测量列数', async () => {
    const { vs } = await setup()
    layout.cols = 2
    resizeCb!()
    resizeCb!()
    expect(rafQueue.size).toBe(1)
    expect(vs.columns.value).toBe(1)
    flushRaf()
    expect(vs.columns.value).toBe(2)
  })
})

describe('useVirtualScroll 高卡片', () => {
  it('展开后计入实际高度，后面的行整体下移；收起后还原', async () => {
    const { vs, tall } = await setup()
    tall.value = ['b2']
    await nextTick()
    resizeCb!()
    flushRaf()
    expect(vs.totalHeight.value).toBe(500 * STRIDE + EXTRA)
    vs.scrollToIndex(2)
    expect(panel().scrollTop).toBe(2 * STRIDE)
    vs.scrollToIndex(10)
    expect(panel().scrollTop).toBe(10 * STRIDE + EXTRA)
    tall.value = []
    expect(vs.totalHeight.value).toBe(500 * STRIDE)
  })

  it('同一行有多张高卡片只计一次，且不拿被拉高的普通卡片当行距', async () => {
    layout.cols = 3
    const { vs } = await setup({ n: 300, tall: ['b0', 'b1'] })
    expect(vs.totalHeight.value).toBe(100 * STRIDE + EXTRA)
  })

  it('没渲染过的高卡片按最近量到的高度估算', async () => {
    const { vs } = await setup({ tall: ['b0', 'b400'] })
    expect(vs.totalHeight.value).toBe(500 * STRIDE + 2 * EXTRA)
  })

  it('视口停在高卡片中间时，该卡片仍在渲染范围内', async () => {
    const { vs, ids } = await setup({ tall: ['b20'] })
    await scrollTo(20 * STRIDE + 100)
    vs.scrollToIndex(20)
    resizeCb!()
    flushRaf()
    await scrollTo(20 * STRIDE + 180 + 250)
    expect(ids()[0]).toBe('b20')
    await scrollTo(20 * STRIDE + 180 + TALL + GAP)
    expect(ids()[0]).toBe('b21')
  })
})

describe('useVirtualScroll 行高随内容变化（小宫格）', () => {
  // 每三行有一行名字占两行
  const height = (row: number) => (row % 3 === 1 ? 116 : 100)
  const exactTop = (row: number) => Array.from({ length: row }, (_, r) => height(r) + GAP).reduce((a, b) => a + b, 0)

  it('滚动到等高的新窗口，每个可见卡片只读取一次位置', async () => {
    layout.cols = 4
    const { vs } = await setup({ n: 10000, vary: true })
    const positions = vi.spyOn(HTMLElement.prototype, 'offsetTop', 'get')
    positions.mockClear()
    await scrollTo(6000)
    expect(positions).toHaveBeenCalledTimes(vs.visibleItems.value.length)
  })

  it('逐行滚过之后，上占位等于各行真实高度之和', async () => {
    layout.cols = 4
    layout.rowHeight = first => height(first / 4)
    const { vs } = await setup({ n: 800, vary: true })
    for (let y = 0; y <= 6000; y += 300) {
      await scrollTo(y)
      expect(vs.padTop.value).toBe(exactTop(vs.startIndex.value / 4))
    }
    expect(vs.startIndex.value).toBeGreaterThan(100)
  })

  it('首行较高时向下再反向滚动，短行底边仍准确切换', async () => {
    layout.cols = 3
    layout.rowHeight = first => first % 6 === 0 ? 130 : 90
    const { vs } = await setup({ n: 600, vary: true })
    const tops = [0]
    for (let row = 0; row < 40; row++) {
      tops.push(tops[row] + (row % 2 === 0 ? 130 : 90) + GAP)
      await scrollTo(tops[row] + 180)
    }
    for (let row = 39; row > 0; row -= 3) {
      await scrollTo(tops[row] + 180)
      expect(vs.startIndex.value).toBe(3 * row)
      expect(vs.padTop.value).toBe(tops[row])
      await scrollTo(tops[row] + 179)
      expect(vs.startIndex.value).toBe(3 * (row - 1))
    }
  })

  it('列数变化后丢弃旧行高重新记录', async () => {
    layout.cols = 4
    layout.rowHeight = first => height(first / 4)
    const { vs } = await setup({ n: 800, vary: true })
    layout.cols = 2
    layout.rowHeight = () => 100
    resizeCb!()
    flushRaf()
    await nextTick()
    expect(vs.totalHeight.value).toBe(400 * (100 + GAP))
  })
})

describe('useVirtualScroll 滚动、数据变化与生命周期', () => {
  it('隐藏时忽略归零的尺寸和位置，停用后不再安排滚动帧', async () => {
    const { vs, enabled } = await setup()
    await scrollTo(9000)
    const first = vs.startIndex.value
    expect(first).toBeGreaterThan(0)
    layout.visible = false
    panel().scrollTop = 0
    resizeCb!()
    flushRaf()
    expect(vs.startIndex.value).toBe(first)
    enabled.value = false
    await nextTick()
    panel().dispatchEvent(new Event('scroll'))
    expect(rafQueue.size).toBe(0)
  })

  it('同一帧内多次滚动只排一次 rAF，执行时取最新位置', async () => {
    const { vs } = await setup()
    for (const y of [1000, 5000, 9000]) {
      panel().scrollTop = y
      panel().dispatchEvent(new Event('scroll'))
    }
    expect(rafQueue.size).toBe(1)
    expect(vs.startIndex.value).toBe(0)
    flushRaf()
    expect(vs.startIndex.value).toBe(Math.floor((9000 - 180) / STRIDE))
  })

  it('等长替换数据立即反映；列表骤减后不留空白', async () => {
    const { vs, items, ids } = await setup()
    items.value = items.value.map((_, i) => ({ data: { id: 'n' + i } }))
    expect(ids()[0]).toBe('n0')
    await scrollTo(40000)
    items.value = makeItems(10)
    expect(ids()).toContain('b9')
    expect(vs.padBottom.value).toBe(0)
  })

  it('scrollToIndex 越界时钳制到首尾', async () => {
    const { vs } = await setup({ n: 50 })
    vs.scrollToIndex(999)
    expect(panel().scrollTop).toBe(49 * STRIDE)
    vs.scrollToIndex(-5)
    expect(panel().scrollTop).toBe(0)
  })

  it('未启用时原样返回全部条目；启用后立即测量并开窗', async () => {
    const { vs, enabled } = await setup({ enabled: false })
    expect(vs.visibleItems.value.length).toBe(500)
    expect(observed.size).toBe(0)
    enabled.value = true
    await nextTick()
    expect(vs.visibleItems.value.length).toBeLessThan(20)
    expect(observed.has(panel())).toBe(true)
  })

  it('卸载后取消在途 rAF、断开观察并不再响应滚动', async () => {
    const { vs } = await setup()
    panel().dispatchEvent(new Event('scroll'))
    expect(rafQueue.size).toBe(1)
    unmount!()
    unmount = null
    expect(rafQueue.size).toBe(0)
    expect(observed.size).toBe(0)
    panel().dispatchEvent(new Event('scroll'))
    expect(rafQueue.size).toBe(0)
    panel().scrollTop = 7
    vs.scrollToIndex(3)
    expect(panel().scrollTop).toBe(7)
  })

  it('没有 ResizeObserver 或找不到滚动容器时不报错', async () => {
    vi.stubGlobal('ResizeObserver', undefined)
    panel().id = 'other'
    const { vs } = await setup({ n: 300 })
    vs.scrollToIndex(5)
    expect(vs.visibleItems.value.length).toBeGreaterThan(0)
    expect(vs.visibleItems.value.length).toBeLessThan(300)
  })
})
