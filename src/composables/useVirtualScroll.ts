import { ref, computed, nextTick, onMounted, onUnmounted, watch, shallowRef, triggerRef, type Ref } from 'vue'

interface VirtualScrollOptions<T> {
  /** 是否启用；关闭时不测量、不监听带来的重算 */
  enabled: Ref<boolean>
  /** 卡片的直接父容器（.card-list-inner）；其父元素顶边即列表起点（上占位块也在里面） */
  listRef: Ref<HTMLElement | null>
  /** 该条目是否比普通行高（列表里展开的卡片） */
  isTall: (item: T) => boolean
  /** 各行高度是否随内容变化（小宫格名字占一行或两行）；为真时逐行记录实际高度 */
  varyRows: Ref<boolean>
  /** 首次测量前的估算行距（卡片高 + 间距） */
  rowHeight?: number
  /** 首次测量前的估算视口高度 */
  containerHeight?: number
  /** 视口上下各多渲染的像素 */
  overscan?: number
  /** 真实滚动根（CardGrid 外层 #panelContent 才有 overflow-y:auto） */
  scrollRootSelector?: string
}

/**
 * useVirtualScroll — 按行开窗的虚拟滚动
 *
 * 只渲染视口附近的若干行，卡片仍走正常文档流，列数、行高、间距全部由原有 CSS 决定，
 * 因此超过阈值后排版与普通列表一致。未渲染的部分由列表前后两个占位块撑高。
 * 占位块必须是卡片容器的兄弟元素：改祖先的 padding 会让浏览器停用滚动锚定。
 *
 * 行距与列数从 DOM 实测：普通行等高，量一行即可；高卡片所在的行单独记下多出的高度，
 * 还没渲染过的按最近量到的估算。小宫格逐行记录，没渲染过的行先按普通行算，偏差由滚动锚定吸收。
 */
export function useVirtualScroll<T extends { data: { id: string } }>(items: Ref<T[]>, options: VirtualScrollOptions<T>) {
  const {
    enabled, listRef, isTall, varyRows,
    rowHeight = 90, containerHeight = 800, overscan = 700,
    scrollRootSelector = '#panelContent',
  } = options

  const scrollTop = ref(0)
  const listTop = ref(0)
  const viewHeight = ref(containerHeight)
  const columns = ref(1)
  const stride = ref(rowHeight)
  /** 高卡片（小宫格为每行首个条目）id → 与普通行的高度差；空键存最近一次的值作估算 */
  const extras = shallowRef(new Map([['', 124]]))

  let scrollEl: HTMLElement | null = null
  let ro: ResizeObserver | null = null
  // 滚动与尺寸变化都合并到下一帧处理：fling 每帧多次 scroll 只重算一次；
  // 也避免在 ResizeObserver 回调里同步改布局触发「loop」告警
  let rafId = 0
  let needMeasure = false
  /** 小宫格的列数与宽度：变化后换行全变，已记录的行高作废 */
  let varyKey = ''

  // 行首 ID 只随数据、列数和展开状态重算。测到新高度时无需再访问每张响应式卡片。
  const candidates = computed(() => {
    const rows: [number, string][] = []
    if (!enabled.value) return rows
    const list = items.value, cols = columns.value, vary = varyRows.value
    for (let i = 0; i < list.length; i += vary ? cols : 1) {
      if (vary || isTall(list[i])) rows.push([Math.floor(i / cols), list[i].data.id])
    }
    return rows
  })
  // [行号、累计高度差、该行底边]。即使某行比基准矮，行底仍单调递增。
  const tallRows = computed(() => {
    const out: [number, number, number][] = []
    const heights = extras.value
    let sum = 0
    for (const [row, id] of candidates.value) {
      if (out[out.length - 1]?.[0] === row) continue
      const delta = heights.get(id) ?? (varyRows.value ? 0 : heights.get(''))
      if (!delta) continue
      sum += delta
      out.push([row, sum, (row + 1) * stride.value + sum])
    }
    return out
  })
  const rowCount = computed(() => Math.ceil(items.value.length / columns.value))

  function upperBound(key: 0 | 2, value: number) {
    const rows = tallRows.value
    let lo = 0, hi = rows.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (rows[mid][key] <= value) lo = mid + 1
      else hi = mid
    }
    return lo
  }
  function rowTop(row: number): number {
    return row * stride.value + (tallRows.value[upperBound(0, row - 1) - 1]?.[1] ?? 0)
  }
  function rowAt(y: number): number {
    const i = upperBound(2, y)
    const limit = tallRows.value[i]?.[0] ?? rowCount.value - 1
    const before = tallRows.value[i - 1]?.[1] ?? 0
    return Math.max(0, Math.min(limit, Math.floor((y - before) / stride.value)))
  }

  const startRow = computed(() => rowAt(scrollTop.value - listTop.value - overscan))
  const endRow = computed(() => Math.min(rowCount.value, rowAt(scrollTop.value - listTop.value + viewHeight.value + overscan) + 1))
  const startIndex = computed(() => startRow.value * columns.value)
  const endIndex = computed(() => Math.min(items.value.length, endRow.value * columns.value))
  const visibleItems = computed(() => (enabled.value ? items.value.slice(startIndex.value, endIndex.value) : items.value))
  const totalHeight = computed(() => rowTop(rowCount.value))
  const padTop = computed(() => rowTop(startRow.value))
  const padBottom = computed(() => totalHeight.value - rowTop(endRow.value))

  function measure() {
    const el = listRef.value
    if (!enabled.value || !scrollEl || !el?.parentElement) return
    // 隐藏面板可能同时报告高度和滚动位置为零，保留切换前的窗口。
    if (!el.offsetHeight) return
    viewHeight.value = scrollEl.clientHeight || containerHeight
    scrollTop.value = scrollEl.scrollTop
    listTop.value = el.parentElement.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop
    const cs = getComputedStyle(el)
    const gap = parseFloat(cs.rowGap) || 0
    columns.value = cs.display === 'grid' ? cs.gridTemplateColumns.split(' ').length : 1

    // 用计算样式取高度：保留小数，且不受悬停 / 入场动画的 transform 影响
    const outer = (card: Element) => parseFloat(getComputedStyle(card).height) + gap
    const cards = Array.from(el.children) as HTMLElement[]
    const vary = varyRows.value
    const key = vary ? `${columns.value}|${el.offsetWidth}` : ''
    const reset = key !== varyKey
    varyKey = key
    let lastTop: number | undefined
    const tall = cards.filter(card => {
      if (!vary) return card.matches('.card-expanded,.group-expanded')
      const top = card.offsetTop
      if (top === lastTop) return false
      lastTop = top
      return true
    })
    // 与高卡片同一行的普通卡片会被拉高，不能拿来量普通行
    const tallTops = vary ? null : new Set(tall.map(card => card.offsetTop))
    // 小宫格以首次量到的行为基准，之后不变，其余行都记与它的差
    const plain = vary ? reset && cards[0] : cards.find(card => !tallTops?.has(card.offsetTop))
    if (plain) stride.value = outer(plain) || stride.value
    const next = extras.value
    if (reset) { next.clear(); next.set('', 124) }
    let changed = reset
    for (const card of tall) {
      const extra = outer(card) - stride.value
      const id = card.dataset.id || card.dataset.groupId || ''
      // 小宫格未记录的行默认等高。新出现的等高行无需重算整份累计高度。
      if (vary && extra === 0) {
        if (next.delete(id)) changed = true
      } else if (next.get(id) !== extra) {
        next.set(id, extra)
        changed = true
      }
    }
    if (!vary && tall.length) {
      const last = tall[tall.length - 1]
      const estimate = next.get(last.dataset.id || last.dataset.groupId || '')!
      if (next.get('') !== estimate) { next.set('', estimate); changed = true }
    }
    if (changed) triggerRef(extras)
  }

  function schedule() {
    if (rafId || !enabled.value) return
    rafId = requestAnimationFrame(() => {
      rafId = 0
      if (needMeasure) measure()
      else if (scrollEl) scrollTop.value = scrollEl.scrollTop
      needMeasure = false
    })
  }
  function onResize() {
    needMeasure = true
    schedule()
  }

  /** 重新观察并立即测量（容器重建、启用虚拟化时，赶在绘制前算对） */
  function rebind() {
    ro?.disconnect()
    if (rafId) cancelAnimationFrame(rafId)
    rafId = 0
    needMeasure = false
    if (!enabled.value || !scrollEl) return
    if (listRef.value) ro?.observe(listRef.value)
    ro?.observe(scrollEl)
    measure()
  }

  onMounted(() => {
    scrollEl = document.querySelector<HTMLElement>(scrollRootSelector)
    scrollEl?.addEventListener('scroll', schedule, { passive: true })
    if (typeof ResizeObserver !== 'undefined') ro = new ResizeObserver(onResize)
    rebind()
  })
  watch([enabled, listRef, varyRows], rebind, { flush: 'post' })
  // 逐行高度必须在该行渲染期间量到，不能等它滚出后再补
  watch([startIndex, endIndex, items], () => { if (varyRows.value) measure() }, { flush: 'post' })

  onUnmounted(() => {
    scrollEl?.removeEventListener('scroll', schedule)
    ro?.disconnect()
    cancelAnimationFrame(rafId)
    scrollEl = null
  })

  /** 把指定数据索引所在行滚到列表可视区顶部（未挂载时静默） */
  function scrollToIndex(index: number) {
    if (!scrollEl) return
    measure()
    const last = Math.max(0, items.value.length - 1)
    // 不加 listTop：该行正好停在列表原本的起始位置，不会被顶部浮层盖住
    const top = rowTop(Math.floor(Math.max(0, Math.min(index, last)) / columns.value))
    // 按目标位置开窗；刚切换布局时占位块还是旧高度，真实滚动会被截断，等渲染后再补一次
    const apply = () => { if (scrollEl) scrollEl.scrollTop = top }
    scrollTop.value = top
    apply()
    void nextTick(apply)
  }

  return { visibleItems, totalHeight, padTop, padBottom, startIndex, endIndex, columns, scrollToIndex }
}
