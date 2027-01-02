<template>
  <div id="searchSuggestList" class="search-suggest" v-show="visible" role="listbox" :aria-label="t('search.suggestions')">
    <template v-for="(item, idx) in results" :key="item.id">
      <div v-if="item._divider" class="ss-divider">{{ item._divider }}</div>
      <!-- A3-002：active 用 selectable 下标，避免分隔线与键盘 activeIdx 错位 -->
      <div v-else class="search-suggest-item" :class="{ active: selectableIdxAt[idx] === activeIdx }"
           role="option" :id="'searchSuggestOpt' + selectableIdxAt[idx]" :aria-selected="selectableIdxAt[idx] === activeIdx"
           @click="onPick(item)" @mouseenter="activeIdx = selectableIdxAt[idx]">
        <span v-if="item._isGroup" class="ss-icon" aria-hidden="true" v-html="I.note"></span>
        <!-- 图标没到之前先显示首字母，与书签卡片一致；加载失败就一直留着首字母 -->
        <span v-else class="ss-logo" aria-hidden="true">
          <img :key="iconOf(item).src" v-bind="iconOf(item)" alt="" loading="lazy" decoding="async" @load="onIconLoad" @error="onIconError">
          <span class="ss-logo-fb">{{ displayText(item.title || item.url || '').trim().charAt(0) || '?' }}</span>
        </span>
        <span class="ss-name" v-html="renderHighlight(item._highlights, item._isGroup ? 'name' : 'title', displayText(item._displayTitle || item.title || item.name || ''))"></span>
        <span v-if="item._semanticReason" class="ss-semantic-tag" :title="item._semanticReason">{{ item._semanticReason }}</span>
        <span v-if="item._ago" class="ss-ago">{{ item._ago }}</span>
        <span v-else class="ss-url">{{ item._isGroup ? tN('count.bookmarks', item.bookmarkIds?.length || 0) : domain(item.url || '') }}</span>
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
import { favicon, domain, displayText, getOfficialDarkIcon, isDarkInvertSite } from '../../utils.js'
import { renderHighlight } from './searchSuggestRender.js'
import { openBookmark } from '../../composables/domain/useBookmark.js'
import { toggleGroupFocus } from '../../composables/domain/useGroup.js'
import { searchWithHighlights, isSearchPending } from '../../lib/search.js'
import { I } from '../../config/icons.js'
import { MAX_SUGGESTIONS } from '../../config/constants.js'
import { isProUser } from '../../composables/domain/useEntitlement.js'
import { t, tN } from '../../i18n/index.js'
import { agoText } from '../../lib/agoText.js'
import { SEED_BOOKMARK_IDS } from '../../lib/retentionPrompts.js'
import type { SearchResultItem } from '../../lib/search.js'
import type { Bookmark } from '../../types.js'

/** 输入框里此刻的字；比 ui.searchQuery 早一个防抖间隔 */
const props = defineProps<{ typing?: string }>()

const ui = useUIStore()
const dataStore = useDataStore()
const toastStore = useToastStore()
const authStore = useAuthStore()
const open = ref(false)
const activeIdx = ref(-1)

type SuggestItem = SearchResultItem & { _ago?: string }

const RECENT_MAX = 5
/** 没输入关键词：列最近收藏的几条。按收藏时间，不按修改时间——改个标题不该让旧书签冒上来 */
function recentItems(): SuggestItem[] {
  const top: Bookmark[] = []
  for (const b of dataStore.bookmarks) {
    if (b.deletedAt || !(b.createdAt > 0) || SEED_BOOKMARK_IDS.has(b.id)) continue
    if (top.length === RECENT_MAX && b.createdAt <= top[RECENT_MAX - 1].createdAt) continue
    // 加密未解锁的没有可读的名字，列出来也认不得
    if (!displayText(b.title) && !displayText(b.url)) continue
    const at = top.findIndex(x => x.createdAt < b.createdAt)
    top.splice(at < 0 ? top.length : at, 0, b)
    if (top.length > RECENT_MAX) top.pop()
  }
  if (!top.length) return []
  return [
    { id: '__recent', _divider: t('search.recent'), _highlights: {} },
    ...top.map(b => ({ id: b.id, title: displayText(b.title) || domain(b.url), url: b.url, _highlights: {}, _ago: agoText(b.createdAt) })),
  ]
}

const GROUPS_MAX = 3
/** 只留列表里有的；排名靠后没取到的从列表补上，不会出现列表有、下拉没有 */
function narrowToList(ranked: SuggestItem[]): SuggestItem[] {
  const pick = (kept: SuggestItem[], rest: SuggestItem[], max: number) => {
    const ids = new Set(kept.map(i => i.id))
    return [...kept, ...rest.filter(i => !ids.has(i.id))].slice(0, max)
  }
  // 只因子书签命中才留在列表里的上级，下拉里不再单列
  const childHit = new Set(ranked.map(i => dataStore.bookmarkMap[i.id]?.parentId))
  const bms = dataStore.filteredBookmarks, groups = dataStore.filteredGroups
  const bmIds = new Set(bms.map(b => b.id)), groupIds = new Set(groups.map(g => g.id))
  const topGroups = pick(ranked.filter(i => i._isGroup && groupIds.has(i.id)),
    groups.slice(0, GROUPS_MAX * 2).map(g => ({ id: g.id, name: g.name, _isGroup: true, bookmarkIds: g.bookmarkIds, _highlights: {} })), GROUPS_MAX)
  return [...topGroups, ...pick(ranked.filter(i => !i._isGroup && bmIds.has(i.id)),
    bms.filter(b => !childHit.has(b.id)).slice(0, MAX_SUGGESTIONS * 2).map(b => ({ id: b.id, title: displayText(b.title), url: displayText(b.url), _highlights: {} })), MAX_SUGGESTIONS - topGroups.length)]
}

const results = computed<SuggestItem[]>(() => {
  if (ui.focusedGroupId) return []
  const q = (ui.searchQuery || '').trim()
  if (!q) return open.value && !props.typing?.trim() ? recentItems() : []

  // 选了标签或「只看该分类」时，下拉与列表同一范围
  const narrowed = ui.searchInCat || ui.activeAttrs.length > 0 || ui.excludedAttrs.length > 0
  let items: SuggestItem[] = searchWithHighlights(
    dataStore.bookmarks,
    dataStore.siblingGroups,
    q,
    dataStore.bookmarkMap,
    dataStore.customAttributes,
    narrowed ? MAX_SUGGESTIONS * 6 : MAX_SUGGESTIONS,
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

  if (narrowed) items = narrowToList(items)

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
  // 搜索词为空时，只有光标在搜索框里才列最近收藏
  open.value = !ui.focusedGroupId && (!!ui.searchQuery?.trim() || !!document.activeElement?.matches('.search-input'))
  activeIdx.value = -1
  enterQueued = false
}

// 大库：结果还没算完就按了回车，先记下，等这个词的结果到了再打开第一条
let enterQueued = false
watch(results, () => {
  if (!enterQueued || isSearchPending(ui.searchQuery)) return
  enterQueued = false
  if (visible.value) select(selectable.value[0])
})

// sync：顶栏在回车时才把最后几个字同步过来，这里要当场换成新词的结果
watch(() => ui.searchQuery, updateVisibility, { flush: 'sync' })

/** 刚打的字还没生效时，眼前仍是上一个词的结果：这一下不算，免得打开不相干的网站 */
function onPick(item: SearchResultItem) {
  if (props.typing !== undefined && props.typing !== ui.searchQuery) return
  select(item)
}

function select(item: SearchResultItem) {
  ui.searchQuery = ''
  open.value = false // 放在清空之后：清空会触发 updateVisibility，光标还在框里时又会展开
  if (item._isGroup) {
    toggleGroupFocus(item.id)
  } else {
    const bm = dataStore.bookmarkMap[item.id]
    if (bm) openBookmark(bm)
  }
}

function hide() { open.value = false; enterQueued = false }

function onDocClick(e: MouseEvent) {
  const el = e.target as HTMLElement
  if (!el.closest('.search-wrapper')) hide()
  else if (!open.value && el.matches('.search-input')) updateVisibility() // 光标本来就在框里，再点一下重新展开
}

function onFocusIn(e: FocusEvent) {
  const el = e.target as HTMLElement
  if (el.matches('.search-input')) updateVisibility()
  else if (!el.closest('.search-wrapper')) hide() // Tab 走开后下拉不再挡着页面
}

function onKeydown(e: KeyboardEvent) {
  if (!(e.target as HTMLElement | null)?.closest?.('.search-wrapper')) return
  if (e.isComposing || e.keyCode === 229) return
  // A3-003 / M11：任一 modal / 面板 / 确认框 / Auth / 命令面板打开时不抢键
  if (
    Object.values(ui.modals).some(Boolean) ||
    ui.panels.settings || ui.panels.trash || ui.panels.history || ui.panels.shortcutHelp ||
    ui.overlays.deadLinks || ui.overlays.addPopover || ui.overlays.feedback || ui.overlays.messages ||
    toastStore.confirmOpen || authStore.authModalOpen ||
    document.querySelector('.cmd-mask.open')
  ) return
  // 焦点在清除按钮上时，回车和方向键归按钮自己
  if (e.key !== 'Escape' && !(e.target as HTMLElement).matches('.search-input')) return
  const shown = visible.value // 先取一次结果，大库才会开始检索这个词
  if (e.key === 'Enter' && open.value && activeIdx.value < 0 && isSearchPending(ui.searchQuery)) {
    e.preventDefault()
    enterQueued = true
    return
  }
  if (!shown) return
  const len = selectable.value.length
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    activeIdx.value = activeIdx.value < len - 1 ? activeIdx.value + 1 : 0
    scrollToActive()
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    activeIdx.value = activeIdx.value > 0 ? activeIdx.value - 1 : len - 1
    scrollToActive()
  } else if (e.key === 'Enter') {
    // 空搜索框按回车不该打开网站，用方向键选中了才算
    if (!ui.searchQuery.trim() && activeIdx.value < 0) return
    e.preventDefault()
    select(selectable.value[activeIdx.value] || selectable.value[0])
  } else if (e.key === 'Escape') {
    hide()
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
})
onUnmounted(() => {
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('focusin', onFocusIn)
  document.removeEventListener('keydown', onKeydown)
})

// 与书签卡片同一套图标：用户自定义的优先，深色模式下换深色版或反色
function iconOf(item: SearchResultItem) {
  const url = item.url || ''
  const bm = dataStore.bookmarkMap[item.id]
  const dark = ui.themeColor === 'dark' ? bm?.iconDark || getOfficialDarkIcon(url) : ''
  const src = dark || favicon(url, bm?.icon)
  return { src, class: { 'dark-invert': !dark && isDarkInvertSite(url, src, bm?.attributes) } }
}

function onIconLoad(e: Event) { (e.target as HTMLImageElement).dataset.state = 'loaded' }
function onIconError(e: Event) { (e.target as HTMLImageElement).dataset.state = 'error' }

defineExpose({ hide, visible, activeOptionId })
</script>
