<template>
  <div :class="gridClass" id="cardGrid" data-testid="lv-card-grid" ref="gridRef" role="list">
    <template v-if="combinedList.length">
      <!-- 条目很多时只渲染视口附近的行，前后用占位块撑高（见 useVirtualScroll），排版与普通列表相同 -->
      <div v-if="useVirtual" :style="{ height: padTop + 'px' }"></div>
      <div ref="listRef" class="card-list-inner">
        <template v-for="item in visibleItems" :key="(item.type === 'group' ? 'g-' : 'b-') + item.data.id">
          <GroupCard v-if="item.type === 'group'" :group="item.data" />
          <BookmarkCard v-else :bookmark="item.data" />
        </template>
      </div>
      <div v-if="useVirtual" :style="{ height: padBottom + 'px' }"></div>
    </template>
    <div v-else-if="isFiltered" class="empty" data-testid="lv-empty-filtered">
      <h3>{{ t('common.noResults') }}</h3>
      <!-- 本地其实有，只是被分类或标签挡住：先指回去，不急着去找别的网站 -->
      <button v-if="blockedBy === 'cat'" type="button" class="btn btn-secondary btn-sm empty-ai-btn" data-testid="lv-empty-all" @click="ui.searchInCat = false">{{ tN('cards.showAllMatches', counts.all) }}</button>
      <button v-else-if="blockedBy === 'tag'" type="button" class="btn btn-secondary btn-sm empty-ai-btn" data-testid="lv-empty-tags" @click="clearTags">{{ tN('cards.clearTagFilter', ui.searchInCat ? counts.catUntagged : counts.untagged) }}</button>
      <button v-else-if="blockedBy === 'both'" type="button" class="btn btn-secondary btn-sm empty-ai-btn" data-testid="lv-empty-both" @click="clearAll">{{ tN('cards.clearAllFilter', counts.untagged) }}</button>
      <button v-else-if="aiSearchQ" type="button" class="btn btn-secondary btn-sm empty-ai-btn" data-testid="lv-empty-ai" @click="onAiSearch">{{ t('cards.aiFindSites') }}</button>
    </div>
    <div v-else class="empty" data-testid="lv-empty">
      <div class="empty-icon" v-html="bookmarkIcon"></div>
      <h3>{{ t('cards.emptyTitle') }}</h3>
      <div v-if="!ui.shareMode" class="empty-actions">
        <button type="button" class="btn btn-primary btn-sm" data-testid="lv-empty-add" @click="openBmModal()">{{ t('common.add') }}</button>
        <button type="button" class="btn btn-sm" data-testid="lv-empty-import" @click="openImportGuide">{{ t('cards.importBookmarks') }}</button>
      </div>
    </div>
  </div>
</template>
<script setup lang="ts">
import { ref, computed, onUnmounted } from 'vue'
import { I } from '../../config/icons.js'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'
import type { CardItem } from '../../types.js'
import { useCombinedList } from '../../composables/useCombinedList.js'
import { useVirtualScroll } from '../../composables/useVirtualScroll.js'
import { useMobileDragReorder } from '../../composables/interaction/useMobileDragReorder.js'
import BookmarkCard from './BookmarkCard.vue'
import GroupCard from './GroupCard.vue'
import { provideListNav, cardReveal, type ListNav, type ListNavTarget } from '../../composables/useListNav.js'
import { t, tN } from '../../i18n/index.js'
import { openBmModal } from '../../composables/domain/useBookmark.js'
import { openImportGuide } from '../../lib/retentionPrompts.js'
import { provideTileLayout } from './tileLayout.js'

const ui = useUIStore()
const ds = useDataStore()
const bookmarkIcon = I.emptyBookmark
// 搜索/属性筛选无结果与「真的没有内容」分开：前者只说无匹配，后者直接给新建与导入入口
const isFiltered = computed(() => !!ui.searchQuery?.trim() || ui.activeAttrs.length > 0)
// 无匹配时才给全网找站入口（搜索下拉不再常驻），分享态 / 关闭 AI 时不显示
const aiSearchQ = computed(() => (!ui.shareMode && ui.aiEnabled ? (ui.searchQuery || '').trim() : ''))
const counts = computed(() => ui.searchQuery?.trim() && !ui.shareMode ? ds.searchScopeCounts : { all: 0, cat: 0, untagged: 0, catUntagged: 0 })
/** 是什么挡住了本地结果；按钮上的条数就是点下去会出现的条数 */
const blockedBy = computed(() => {
  const { all, untagged, catUntagged } = counts.value
  if (all) return 'cat'
  if (!untagged) return ''
  return !ui.searchInCat || catUntagged ? 'tag' : 'both'
})
function clearAll() {
  clearTags()
  ui.searchInCat = false
}
function clearTags() {
  ui.activeAttrs = []
  ui.excludedAttrs = []
}
function onAiSearch() {
  const q = aiSearchQ.value
  ui.searchQuery = ''
  ui.openAiAssistant(q)
}
const gridRef = ref(null)
const listRef = ref<HTMLElement | null>(null)
const { combinedList } = useCombinedList()

// H13 修复：虚拟滚动用 absolute 定位 + 仅渲染可见项，useMobileDragReorder 依赖
// 容器 children 真实 DOM 顺序与 listRef 一一对应，虚拟模式下 getItems 只拿得到
// 可见片段且索引与 combinedList 错位，reorder 必然错误。批量模式本就需要全量 DOM
// 才能拖拽排序，故 batchMode 时强制走非虚拟完整列表，>100 项
// 仅在非批量时启用虚拟滚动。
// 小宫格是轻量图标瓦片，阈值放宽到 600
const virtualThreshold = computed(() => (ui.layoutMode === 'mini-grid' ? 600 : 100))
const useVirtual = computed(() => combinedList.value.length > virtualThreshold.value && !ui.batchMode && !ui.focusedGroupId)
// 小宫格图标启动器：BookmarkCard / GroupCard 注入后改渲染瓦片
provideTileLayout(computed(() => ui.layoutMode === 'mini-grid' && !ui.focusedGroupId))
// 大宫格与列表的卡片是固定高度（列表里展开的除外）；小宫格行高随名字行数变化
const isTall = (item: CardItem) => ui.layoutMode === 'list' && ui.expandedIds.includes(item.data.id)
const varyRows = computed(() => ui.layoutMode === 'mini-grid')
const { visibleItems, padTop, padBottom, scrollToIndex } = useVirtualScroll(combinedList, { enabled: useVirtual, listRef, isTall, varyRows })

// 键盘跨屏导航（listCardKeyboard 数据索引级替代 DOM 可见项导航）：
// 虚拟滚动只渲染可见片段，DOM 导航会在屏幕边缘断裂；此处基于 combinedList 全量索引
// 定位目标，未渲染（屏幕外）时先 scrollToIndex 滚动，下一帧渲染后再聚焦。
const _cardSelFor = (t: ListNavTarget) =>
  t.type === 'group'
    ? `#cardGrid .group-card[data-group-id="${t.id}"]`
    : `#cardGrid .card[data-id="${t.id}"]:not(.group-card)`
const _focusByTarget = (t: ListNavTarget, smooth: boolean) => {
  const sel = _cardSelFor(t)
  const el = document.querySelector(sel) as HTMLElement | null
  if (!el) return false
  el.focus({ preventScroll: false })
  el.scrollIntoView({ block: 'nearest', behavior: smooth ? 'smooth' : 'auto' })
  return true
}
const _indexOf = (t: ListNavTarget) => combinedList.value.findIndex(item => item.type === t.type && item.data.id === t.id)
const _focusIndex = (idx: number): boolean => {
  const target = combinedList.value[idx]
  if (!target) return false
  const t: ListNavTarget = { type: target.type, id: target.data.id }
  if (_focusByTarget(t, true)) return true
  // 虚拟滚动未渲染：先滚到索引，下一帧渲染后聚焦
  scrollToIndex(idx)
  requestAnimationFrame(() => _focusByTarget(t, false))
  return true
}
const listNav = ref<ListNav | null>({
  navigate(from: ListNavTarget, delta: number): boolean {
    const fromIdx = _indexOf(from)
    if (fromIdx < 0) return false
    const next = Math.min(Math.max(fromIdx + delta, 0), combinedList.value.length - 1)
    return next !== fromIdx && _focusIndex(next)
  },
  navigateEdge(_from: ListNavTarget, edge: 'start' | 'end'): boolean {
    return _focusIndex(edge === 'start' ? 0 : combinedList.value.length - 1)
  },
})
// AI 引用定位：目标在屏幕外未渲染时，先滚到它所在的行
const reveal = (t: ListNavTarget) => {
  const idx = _indexOf(t)
  if (useVirtual.value && idx >= 0) scrollToIndex(idx)
}
cardReveal.fn = reveal
onUnmounted(() => { if (cardReveal.fn === reveal) cardReveal.fn = null })
// 卡片组件 inject 使用；ref 常量即可（导航实现闭包引用响应式 combinedList/scrollToIndex）
provideListNav(listNav)

const gridClass = computed(() => {
  if (ui.focusedGroupId) return 'card-grid focus-view' + (ui.isMobile ? ' focus-mobile' : '')
  return `card-grid ${ui.layoutMode}-view` + (useVirtual.value ? ' virtual-scroll' : '')
})

// 移动端批量模式拖拽排序（纯 pointer events）
// batchMode 时 useVirtual 为 false，listRef 内是全量卡片
// 仅 Y 轴跟手 + leadEdge×midY 落点（列表/小宫格共用同一单列语义）。
// 历史：曾为大宫格 grid-view 注入 axis:'xy' 走 2D 最近邻落点，但移动端 grid 模式被
// SettingsPanel 双重拦截（line 33 移动端不显按钮 + line 269 isMobile 时 return）不可达，
// 且小宫格（现为图标启动器）批量模式不显拖拽手柄 → 2D 路径
// 全程死代码，已整体删除回归纯 Y。
useMobileDragReorder(listRef, combinedList)
</script>
