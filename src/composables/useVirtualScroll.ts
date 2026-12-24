import { ref, computed, onMounted, onUnmounted, watch, shallowRef, type Ref } from 'vue'

interface VirtualScrollOptions<T> {
  /** 是否启用；关闭时不测量、不监听带来的重算 */
  enabled: Ref<boolean>
  /** 卡片的直接父容器（.card-list-inner）；其父元素顶边即列表起点（上占位块也在里面） */
  listRef: Ref<HTMLElement | null>
  /** 该条目是否比普通行高（列表里展开的卡片、大宫格里有正文的卡片） */
  isTall: (item: T) => boolean
  /** 上述高卡片在 DOM 里的选择器，须与 isTall 口径一致 */
  tallSelector: Ref<string>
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
 * 还没渲染过的按最近量到的估算（大宫格的高行彼此等高，估算即准确值）。
 */
export function useVirtualScroll<T extends { data: { id: string } }>(items: Ref<T[]>, options: VirtualScrollOptions<T>) {
  const {
    enabled, listRef, isTall, tallSelector,
    rowHeight = 90, containerHeight = 800, overscan = 700,
    scrollRootSelector = '#panelContent',
  } = options

  const scrollTop = ref(0)
  const listTop = ref(0)
  const viewHeight = ref(containerHeight)
  const columns = ref(1)
  const stride = ref(rowHeight)
  /** 高卡片 id → 比普通行多出的高度；空键存最近一次的值作估算 */
  const extras = shallowRef(new Map([['', 124]]))

  let scrollEl: HTMLElement | null = null
  let ro: ResizeObserver | null = null
  // 滚动与尺寸变化都合并到下一帧处理：fling 每帧多次 scroll 只重算一次；
  // 也避免在 ResizeObserver 回调里同步改布局触发「loop」告警
  let rafId = 0
  let needMeasure = false

  /** 高行 [行号, 多出高度]，按行号升序，每行只记一次 */
  const tallRows = computed(() => {
    const out: [number, number][] = []
    if (!enabled.value) return out
    items.value.forEach((it, i) => {
      const row = Math.floor(i / columns.value)
      if (out[out.length - 1]?.[0] === row || !isTall(it)) return
      out.push([row, extras.value.get(it.data.id) ?? extras.value.get('')!])
    })
    return out
  })
  const rowCount = computed(() => Math.ceil(items.value.length / columns.value))

  /** 第 row 行的顶边（相对列表起点） */
  function rowTop(row: number): number {
    let y = row * stride.value
    for (const [r, extra] of tallRows.value) {
      if (r >= row) break
      y += extra
    }
    return y
  }
  /** 纵坐标 y 落在第几行（钳制在有效范围内） */
  function rowAt(y: number): number {
    let limit = rowCount.value - 1
    for (const [r, extra] of tallRows.value) {
      if (y < (r + 1) * stride.value + extra) { limit = Math.min(limit, r); break }
      y -= extra
    }
    return Math.max(0, Math.min(limit, Math.floor(y / stride.value)))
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
    viewHeight.value = scrollEl.clientHeight || containerHeight
    scrollTop.value = scrollEl.scrollTop
    // 面板隐藏或尚未布局时量不到尺寸，沿用上次的值
    if (!el.offsetHeight) return
    listTop.value = el.parentElement.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top + scrollEl.scrollTop
    const cs = getComputedStyle(el)
    const gap = parseFloat(cs.rowGap) || 0
    columns.value = cs.display === 'grid' ? cs.gridTemplateColumns.split(' ').length : 1

    // 用计算样式取高度：保留小数，且不受悬停 / 入场动画的 transform 影响
    const outer = (card: Element) => parseFloat(getComputedStyle(card).height) + gap
    const cards = Array.from(el.children) as HTMLElement[]
    const tall = tallSelector.value ? cards.filter(card => card.matches(tallSelector.value)) : []
    // 与高卡片同一行的普通卡片会被拉高，不能拿来量普通行
    const tallTops = new Set(tall.map(card => card.offsetTop))
    const plain = cards.find(card => !tallTops.has(card.offsetTop))
    if (plain) stride.value = outer(plain) || stride.value
    const next = new Map(extras.value)
    for (const card of tall) {
      const extra = outer(card) - stride.value
      next.set(card.dataset.id || card.dataset.groupId || '', extra).set('', extra)
    }
    if ([...next].some(([id, h]) => extras.value.get(id) !== h)) extras.value = next
  }

  function schedule() {
    if (rafId) return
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
  watch([enabled, listRef], rebind, { flush: 'post' })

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
    scrollEl.scrollTop = rowTop(Math.floor(Math.max(0, Math.min(index, last)) / columns.value))
    scrollTop.value = scrollEl.scrollTop
  }

  return { visibleItems, totalHeight, padTop, padBottom, startIndex, endIndex, columns, scrollToIndex }
}
