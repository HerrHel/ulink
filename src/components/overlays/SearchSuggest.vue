<template>
  <div id="searchSuggestList" class="search-suggest" v-show="visible" role="listbox" :aria-label="t('search.suggestions')">
    <template v-for="(item, idx) in results" :key="item.id">
      <div v-if="item._divider" class="ss-divider">{{ item._divider }}</div>
      <!-- A3-002：active 用 selectable 下标，避免分隔线与键盘 activeIdx 错位 -->
      <div v-else class="search-suggest-item" :class="{ active: selectableIdxAt[idx] === activeIdx }"
           role="option" :id="'searchSuggestOpt' + selectableIdxAt[idx]" :aria-selected="selectableIdxAt[idx] === activeIdx"
           @click="select(item)" @mouseenter="activeIdx = selectableIdxAt[idx]">
        <span v-if="item._isGroup" class="ss-icon" aria-hidden="true" v-html="I.note"></span>
        <img v-else :src="favicon(item.url || '')" alt="" @error="onFaviconError($event, item.title || item.url || '')">
        <span class="ss-name" v-html="renderHighlight(item._highlights, item._isGroup ? 'name' : 'title', displayText(item._displayTitle || item.title || item.name || ''))"></span>
        <span v-if="item._semanticReason" class="ss-semantic-tag" :title="item._semanticReason">{{ item._semanticReason }}</span>
        <span class="ss-url">{{ item._isGroup ? tN('count.bookmarks', item.bookmarkIds?.length || 0) : domain(item.url || '') }}</span>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted } from 'vue'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'
import { useToastStore } from '../../stores/toast.js'
import { useAuthStore } from '../../stores/auth.js'
import { favicon, domain, faviconInitials, displayText } from '../../utils.js'
import { renderHighlight } from './searchSuggestRender.js'
import { openBookmark } from '../../composables/domain/useBookmark.js'
import { toggleGroupFocus } from '../../composables/domain/useGroup.js'
import { searchWithHighlights } from '../../lib/search.js'
import { I } from '../../config/icons.js'
import { MAX_SUGGESTIONS } from '../../config/constants.js'
import { isProUser } from '../../composables/domain/useEntitlement.js'
import { t, tN } from '../../i18n/index.js'
import type { SearchResultItem } from '../../lib/search.js'

const ui = useUIStore()
const dataStore = useDataStore()
const toastStore = useToastStore()
const authStore = useAuthStore()
const open = ref(false)
const activeIdx = ref(-1)

const results = computed<SearchResultItem[]>(() => {
  if (ui.focusedGroupId) return []
  const q = (ui.searchQuery || '').trim()
  if (!q) return []

  const items = searchWithHighlights(
    dataStore.bookmarks,
    dataStore.siblingGroups,
    q,
    dataStore.bookmarkMap,
    dataStore.customAttributes,
    MAX_SUGGESTIONS,
    // 传 _searchVersion 让 Fuse 基准仅在 CRUD（version bump）时重建；
    // 旧调用不传 version（默认 -1）→ 每个键击重建 Fuse。基准用全量 bookmarks/siblingGroups
    //（稳定引用，CRUD 才变），软删/分类过滤推到下方结果层。与 data.ts filteredBookmarks 共享同一份缓存。
    dataStore._searchVersion,
    false,
    ui.semanticSearchEnabled && isProUser(),
  ).filter(r => {
    if (r._isGroup) return !dataStore.groupMap[r.id]?.deletedAt
    return !dataStore.bookmarkMap[r.id]?.deletedAt
  })

  // 在组和书签之间插入分隔线
  const firstBmIdx = items.findIndex(i => !i._isGroup)
  if (firstBmIdx > 0) items.splice(firstBmIdx, 0, { id: '__divider', _divider: t('search.bookmarks'), _highlights: {} })
  // 全网找站入口改放在「无匹配结果」空状态里，下拉只列本地结果，不再常驻打扰
  return items.slice(0, MAX_SUGGESTIONS + 1)
})

// A3-002：可选项与 results 下标解耦
const selectable = computed(() => results.value.filter(r => !r._divider))
// 预计算每个 results 下标对应的 selectable 下标（分隔线处继承前一个），模板 O(1) 查表替代每行 O(idx) 循环
const selectableIdxAt = computed(() => {
  let n = -1
  return results.value.map(r => { if (!r._divider) n++; return n })
})

// 由结果推导，不在按键那一刻定死：首次搜索要等检索库加载，结果晚到时下拉也要出来
const visible = computed(() => open.value && results.value.length > 0)
const activeOptionId = computed(() => (visible.value && activeIdx.value >= 0 ? `searchSuggestOpt${activeIdx.value}` : undefined))

function updateVisibility() {
  open.value = !!ui.searchQuery?.trim() && !ui.focusedGroupId
  activeIdx.value = -1
}

// sync：顶栏在回车时才把最后几个字同步过来，这里要当场换成新词的结果
watch(() => ui.searchQuery, updateVisibility, { flush: 'sync' })

function select(item: SearchResultItem) {
  open.value = false
  ui.searchQuery = ''
  if (item._isGroup) {
    toggleGroupFocus(item.id)
  } else {
    const bm = dataStore.bookmarkMap[item.id]
    if (bm) openBookmark(bm)
  }
}

function hide() { open.value = false }

function onDocClick(e: MouseEvent) { if (!(e.target as HTMLElement).closest('.search-wrapper')) open.value = false }

function onFocusIn(e: FocusEvent) { if ((e.target as HTMLElement).matches('.search-input')) updateVisibility() }

// 输入法确认选词后，Chrome/Windows 会紧跟一个普通的回车；不能拿它当「打开第一条结果」
let composedAt = -Infinity
function onCompositionEnd() { composedAt = performance.now() }

function onKeydown(e: KeyboardEvent) {
  if (!(e.target as HTMLElement | null)?.closest?.('.search-wrapper')) return
  if (e.isComposing || e.keyCode === 229 || (e.key === 'Enter' && performance.now() - composedAt < 60)) return
  // A3-003 / M11：任一 modal / 面板 / 确认框 / Auth / 命令面板打开时不抢键
  if (
    Object.values(ui.modals).some(Boolean) ||
    ui.panels.settings || ui.panels.trash || ui.panels.history || ui.panels.shortcutHelp ||
    ui.overlays.deadLinks || ui.overlays.addPopover || ui.overlays.feedback ||
    toastStore.confirmOpen || authStore.authModalOpen ||
    document.querySelector('.cmd-mask.open')
  ) return
  if (!visible.value) return
  const len = selectable.value.length
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    activeIdx.value = activeIdx.value < len - 1 ? activeIdx.value + 1 : 0
    scrollToActive()
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    activeIdx.value = activeIdx.value > 0 ? activeIdx.value - 1 : len - 1
    scrollToActive()
  } else if (e.key === 'Enter' && activeIdx.value >= 0) {
    e.preventDefault()
    if (selectable.value[activeIdx.value]) select(selectable.value[activeIdx.value])
  } else if (e.key === 'Enter' && selectable.value.length > 0) {
    e.preventDefault()
    select(selectable.value[0])
  } else if (e.key === 'Escape') {
    open.value = false
  }
}

function scrollToActive() {
  const el = document.querySelector('.search-suggest-item.active')
  if (el) el.scrollIntoView({ block: 'nearest' })
}

onMounted(() => {
  document.addEventListener('click', onDocClick)
  document.addEventListener('focusin', onFocusIn)
  document.addEventListener('keydown', onKeydown)
  document.addEventListener('compositionend', onCompositionEnd)
})
onUnmounted(() => {
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('focusin', onFocusIn)
  document.removeEventListener('keydown', onKeydown)
  document.removeEventListener('compositionend', onCompositionEnd)
})

// favicon 加载失败时降级为首字母占位，避免破图
function onFaviconError(e: Event, name?: string) {
  const img = e.target as HTMLImageElement
  if (!img.dataset.fallback) {
    img.dataset.fallback = '1'
    img.src = faviconInitials(name)
  }
}

defineExpose({ hide, visible, activeOptionId })
</script>
