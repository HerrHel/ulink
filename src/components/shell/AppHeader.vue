<template>
  <header ref="headerRef" class="panel-header" :class="{ 'header-tight': tight && !ui.focusedGroupId && !shareMode && ui.activeView !== 'ai' }" @dblclick="onDblClick">
    <div class="header-left">
      <button v-show="!ui.focusedGroupId && !shareMode" class="hamburger-btn" id="hamburgerBtn" @click="$emit('toggle-rail')" :title="t('shell.menu')" :aria-label="t('shell.menu')">
        <span aria-hidden="true" v-html="I.hamburger"></span>
        <i v-if="messages.hasUnread" class="rail-unread-dot hamburger-dot" role="img" :aria-label="t('nav.messagesUnread')"></i>
      </button>
      <!-- Share readonly mode & focus mode -->
      <template v-if="shareMode && ui.focusedGroupId && focusedGroup">
        <span class="panel-title-group-icon" @click="$emit('exit-focus')" :title="t('shell.back')">
          <span aria-hidden="true" v-html="I.back"></span>
        </span>
        <span class="panel-breadcrumb">{{ displayName }}</span>
        <span v-if="focusBookmarkCount > 0" class="panel-count">{{ tN('count.bookmarks', focusBookmarkCount) }}</span>
      </template>
      <!-- Share readonly mode: category / group view -->
      <template v-else-if="shareMode">
        <a class="share-brand" href="/" :title="t('common.appName')">
          <BrandLogo :size="20" />
          <span class="share-brand-title">{{ t('common.appName') }}</span>
        </a>
        <span class="share-badge" :title="t('share.readonlyTitle')">{{ t('share.readonly') }}</span>
        <span class="panel-breadcrumb header-share-title" style="margin-left: 8px">{{ panelTitle }}</span>
        <span class="panel-count">{{ panelCountText }}</span>
      </template>
      <!-- Focus mode -->
      <template v-else-if="ui.focusedGroupId && focusedGroup">
        <span class="panel-title-group-icon" @click="$emit('exit-focus')" :title="t('shell.back')">
          <img v-if="focusedGroup.icon" :src="focusedGroup.icon" alt="">
          <span v-else aria-hidden="true" v-html="I.note"></span>
        </span>
        <span class="focus-title-input" contenteditable="true"
              :class="{ 'focus-title-unnamed': !focusedGroup.name || isUnnamed(focusedGroup.name) }"
              @blur="$emit('focus-title-change', $event)" @keydown.enter.prevent="($event.target as HTMLElement).blur()"
              @focus="onTitleFocus">{{ displayName }}</span>
        <span v-if="focusBookmarkCount > 0" class="panel-count" contenteditable="false" @mousedown.prevent>{{ tN('count.bookmarks', focusBookmarkCount) }}</span>
      </template>
      <!-- Normal mode -->
      <template v-else>
        <span class="panel-breadcrumb">{{ panelTitle }}</span>
        <span class="panel-count">{{ panelCountText }}</span>
      </template>
    </div>
    <div v-show="!ui.focusedGroupId && !shareMode && ui.activeView !== 'ai'" class="search-wrapper header-search">
      <div class="search-box">
        <span aria-hidden="true" v-html="I.search"></span>
        <input type="text" class="search-input" :aria-label="t('shell.search')" id="searchInput" data-testid="lv-search-input" v-model="localQuery"
               :placeholder="t('shell.searchPlaceholder')" autocomplete="off" @focus="onSearchFocus"
               role="combobox" aria-autocomplete="list" aria-controls="searchSuggestList"
               :aria-expanded="!!suggestRef?.visible" :aria-activedescendant="suggestRef?.activeOptionId"
               ref="searchInputRef" @keydown.enter="onSearchEnter" @keydown.esc="onSearchEsc">
        <button v-if="localQuery" type="button" class="search-clear" data-testid="lv-search-clear" :title="t('common.clear')" :aria-label="t('common.clear')"
                @mousedown.prevent @click="clearSearch" v-html="I.close"></button>
      </div>
      <SearchSuggest ref="suggestRef" :typing="localQuery" />
    </div>
    <div class="header-right">
      <!-- Share readonly mode：右上角写类按钮整体换成「保存至我的库」+ 布局切换与主题切换 -->
      <template v-if="shareMode">
        <div v-if="isCategoryShare && !ui.focusedGroupId" class="layout-toggle cat-share-layouts">
          <button v-if="!ui.isMobile" class="lt-btn" :class="{ active: ui.layoutMode === 'grid' }" @click="ui.layoutMode = 'grid'" :title="t('filter.layoutGrid')" :aria-label="t('filter.layoutGrid')">
            <span aria-hidden="true" v-html="I.layoutGrid"></span>
          </button>
          <button class="lt-btn" :class="{ active: ui.layoutMode === 'list' }" @click="ui.layoutMode = 'list'" :title="t('filter.layoutList')" :aria-label="t('filter.layoutList')">
            <span aria-hidden="true" v-html="I.layoutList"></span>
          </button>
          <button class="lt-btn" :class="{ active: ui.layoutMode === 'mini-grid' }" @click="ui.layoutMode = 'mini-grid'" :title="t('filter.layoutMiniGrid')" :aria-label="t('filter.layoutMiniGrid')">
            <span aria-hidden="true" v-html="I.layoutMiniGrid"></span>
          </button>
        </div>
        <button class="lt-btn share-theme-btn" @click="ui.toggleTheme($event)" :title="t('nav.toggleThemeLabel')" :aria-label="t('nav.toggleThemeLabel')">
          <span aria-hidden="true" v-html="ui.themeColor === 'dark' ? I.sun : I.moon"></span>
        </button>
        <button class="btn btn-primary btn-sm share-save-btn" @click="onShareFork" :disabled="share.forking">
          {{ forkLabel }}
        </button>
      </template>
      <template v-else>
      <button v-show="!ui.focusedGroupId" class="search-toggle-btn" id="searchToggleBtn" :title="t('shell.search')" :aria-label="t('shell.search')">
        <span aria-hidden="true" v-html="I.search"></span>
      </button>
      <template v-if="ui.focusedGroupId">
        <button class="ft-sb-btn" @click="$emit('focus-edit-group')" :title="t('shell.editGroup')" :aria-label="t('shell.editGroup')">
          <span aria-hidden="true" v-html="I.edit"></span>
        </button>
        <button class="ft-sb-btn" :class="{ 'ft-sb-btn-active': isFocusedGroupPublic }" @click="$emit('focus-share-group')" :title="isFocusedGroupPublic ? t('cards.isPublic') : t('shell.shareGroup')" :aria-label="t('shell.shareGroup')">
          <span aria-hidden="true" v-html="I.share"></span>
        </button>
      </template>
      <!-- 未登录入口只在导航收进抽屉的移动端出现；
           桌面端左下角账户卡已经承担同一入口，两处并排会显得重复 -->
      <button
        v-if="!auth.isLoggedIn && !ui.focusedGroupId && ui.isMobile"
        class="btn btn-ghost btn-sm header-login-btn"
        data-testid="header-login-btn"
        :disabled="auth.isRestoring"
        :aria-busy="auth.isRestoring"
        @click="auth.authModalOpen = true"
        :title="loginLabel"
        :aria-label="loginLabel"
      >
        <span aria-hidden="true" v-html="I.user" class="icon-sm"></span>
        <span class="header-login-text">{{ loginLabel }}</span>
      </button>
      <span v-show="!ui.focusedGroupId" class="settings-wrap" @click.stop>
        <button class="lt-btn" id="btnSettings" data-testid="lv-btn-settings" @click="toggleSettings" :title="t('shell.settings')" :aria-label="t('shell.settings')">
            <span aria-hidden="true" v-html="I.settings" class="icon-sm"></span>
        </button>
        <button
          v-if="auth.isLoggedIn"
          class="header-sync-btn"
          :class="syncState.dotClass"
          @click.stop="toggleSyncPopover"
          :title="syncState.label"
          :aria-label="t('shell.syncStatus')"
        >
          <span class="sync-badge" v-if="syncState.showBadge">{{ syncState.count }}</span>
        </button>
        <SettingsPanel />
        <SyncStatusPopover v-if="auth.isLoggedIn" />
      </span>
      <button v-show="!shareMode && ui.activeView !== 'ai'" class="btn btn-ghost btn-sm" id="btnToggleDetail" @click="$emit('toggle-detail')" :title="t('shell.detailPanel')" :aria-label="t('shell.detailPanel')">
        <span aria-hidden="true" v-html="I.panel" class="icon-sm"></span>
      </button>
      </template>
    </div>
  </header>
</template>

<script setup lang="ts">
import { computed, ref, watch, onMounted, onUnmounted, defineAsyncComponent } from 'vue'
import { useDataStore } from '../../stores/data.js'
import { onSearchStart, onSearchEnd } from '../../composables/ui/searchScroll.js'
import { listScope } from '../../stores/dataGetters.js'
import { CAT_ALL } from '../../config/constants.js'
import { useUIStore } from '../../stores/ui.js'
import { pushNavState } from '../../composables/interaction/useKeyboardOps.js'
import { useSyncStatusStore } from '../../stores/overlay.js'
import { I } from '../../config/icons.js'
import BrandLogo from '../ui/BrandLogo.vue'
import { useAuth } from '../../composables/domain/useAuth.js'
import { useSyncState } from '../../composables/ui/useSyncStatus.js'
import { useShareStore } from '../../stores/share.js'
import { useMessagesStore } from '../../stores/messages.js'
import SearchSuggest from '../overlays/SearchSuggest.vue'
import { preloadSearchLibs } from '../../lib/search.js'
import { largeScaleSearch } from '../../lib/searchClient.js'
import { _bumpSearchVersionIfDirty } from '../../stores/dataGetters.js'
// 异步组件：常驻挂载语义不变，但代码在首屏渲染后再拉取，不进首屏包
const messages = useMessagesStore()
const SettingsPanel = defineAsyncComponent(() => import('./SettingsPanel.vue'))
// 只有登录后点同步状态才用到，不占首屏
const SyncStatusPopover = defineAsyncComponent(() => import('../overlays/SyncStatusPopover.vue'))
import { catLabel, displayText } from '../../utils.js'
import { isUnnamedGroupName } from '../../composables/domain/useGroup.js'
import { t, tN } from '../../i18n/index.js'

const ui = useUIStore()
const dataStore = useDataStore()

/** 点进搜索框就备好检索；书签很多时提前建索引，不等打第一个字才开始 */
function onSearchFocus() {
  void preloadSearchLibs()
  const { bookmarks, siblingGroups: groups, customAttributes } = dataStore
  if (!largeScaleSearch.shouldHandle(bookmarks.length, groups.length)) return
  _bumpSearchVersionIfDirty(dataStore)
  largeScaleSearch.sync({ bookmarks, groups, customAttributes }, dataStore._searchVersion)
}
const emit = defineEmits(['toggle-rail', 'exit-focus', 'focus-title-change', 'toggle-detail', 'search', 'focus-edit-group', 'focus-share-group'])

const auth = useAuth()
const syncState = useSyncState()

// 平板上打开右侧面板后顶栏只剩三四百像素：居中的搜索框会压到标题和数量上，改为依次排开、收起数量。
// 要看的是顶栏自己的宽度而不是窗口宽度，媒体查询做不到
const headerRef = ref<HTMLElement | null>(null)
const tight = ref(false)
let headerObserver: ResizeObserver | undefined
onMounted(() => {
  if (typeof ResizeObserver === 'undefined' || !headerRef.value) return
  headerObserver = new ResizeObserver(([entry]) => {
    tight.value = !ui.isMobile && entry.contentRect.width > 0 && entry.contentRect.width < 500
  })
  headerObserver.observe(headerRef.value)
})
onUnmounted(() => headerObserver?.disconnect())
const syncPopover = useSyncStatusStore()

// 分享只读态：标题 + 只读 chip + 「保存至我的库」
const share = useShareStore()
const shareMode = computed(() => ui.shareMode)
const loginLabel = computed(() => t(auth.isRestoring ? 'nav.restoringTitle' : 'settings.loginRegister'))
const isCategoryShare = computed(() => share.isCategory)
const forkLabel = computed(() => {
  if (share.forking) return t('share.saving')
  // 未登录也能直接保存进本机（保存后再提示登录同步），按钮不再写「登录后…」。
  // 组分享本质是一篇笔记（正文 + 收录书签）：按钮说「保存笔记」；分类分享是「保存到书签库」
  return isCategoryShare.value ? t('share.saveToLibrary') : t('share.saveNote')
})
function onShareFork() { void share.fork() }

function toggleSyncPopover() {
  if (syncPopover.open) syncPopover.hide()
  else syncPopover.show()
}

// 搜索防抖：本地输入值延迟同步到 store
const localQuery = ref(ui.searchQuery)
let _searchTimer: ReturnType<typeof setTimeout> | null = null
watch(localQuery, (val) => {
  if (_searchTimer) clearTimeout(_searchTimer)
  _searchTimer = null
  if (val === ui.searchQuery) return
  if (!val) { ui.searchQuery = ''; return }
  // 小库停顿时更早显示结果，大库保留原来的合并窗口，避免连续派发检索。
  const small = dataStore.bookmarks.length + dataStore.siblingGroups.length * 4 < 300
  _searchTimer = setTimeout(flushSearch, small ? 70 : 150)
})
// 搜索中换了分类就只看新分类；搜索词清空后复位，下次仍从全部书签搜起
watch(() => ui.curCat, (cat) => { ui.searchInCat = !!ui.searchQuery.trim() && cat !== CAT_ALL }, { flush: 'sync' })
watch(() => !!ui.searchQuery.trim(), (on) => {
  if (on) { onSearchStart(); return }
  ui.searchInCat = false
  void onSearchEnd()
}, { flush: 'sync' })
// store 被外部清空时（如退出聚焦），取消待执行的防抖并同步本地值
watch(() => ui.searchQuery, (val) => {
  if (val !== localQuery.value) {
    if (_searchTimer) clearTimeout(_searchTimer)
    localQuery.value = val
  }
})

const searchInputRef = ref<HTMLInputElement | null>(null)
const suggestRef = ref<InstanceType<typeof SearchSuggest> | null>(null)
function flushSearch() {
  if (_searchTimer) clearTimeout(_searchTimer)
  ui.searchQuery = localQuery.value
}
/** 打完字立刻回车：先把还在防抖里的几个字同步过去，否则打开的是上一个词的第一条结果 */
function onSearchEnter(e: KeyboardEvent) {
  if (!e.isComposing && e.keyCode !== 229) flushSearch()
}
/** 下拉开着时 Esc 只收起下拉，再按一次才清空 */
function onSearchEsc(e: KeyboardEvent) {
  if (e.isComposing || suggestRef.value?.visible || !localQuery.value) return
  e.stopPropagation()
  clearSearch()
}
function clearSearch() {
  localQuery.value = ''
  flushSearch()
  searchInputRef.value?.focus()
}

const focusedGroup = computed(() => {
  if (!ui.focusedGroupId) return null
  return dataStore.groupMap[ui.focusedGroupId]
    || (share.group?.id === ui.focusedGroupId ? share.group : null)
    || share.groups.find(g => g.id === ui.focusedGroupId)
    || null
})
const isFocusedGroupPublic = computed(() => Boolean(focusedGroup.value?.isPublic))
/** 「未命名」同时兼容旧存量数据的中文占位值与「未命名笔记」变体 */
function isUnnamed(v: string): boolean {
  return isUnnamedGroupName(v)
}
const displayName = computed(() =>
  focusedGroup.value && focusedGroup.value.name && !isUnnamed(focusedGroup.value.name)
    ? displayText(focusedGroup.value.name)
    : t('common.unnamed')
)
const panelTitle = computed(() => {
  if (ui.activeView === 'ai') {
    return t('nav.aiChat')
  }
  if (shareMode.value?.kind === 'category' && share.category) {
    return displayText(share.category.name) || t('shell.allBookmarks')
  }
  return catLabel(dataStore.categoryMap[listScope(ui)]) || t('shell.allBookmarks')
})
const panelCountText = computed(() => {
  if (ui.activeView === 'ai') {
    return ''
  }
  if (shareMode.value?.kind === 'category') {
    const bCount = share.bookmarks.length
    const gCount = share.groups.length
    return `${tN('count.bookmarks', bCount)} · ${tN('count.groups', gCount)}`
  }
  return tN('count.items', dataStore.filteredBookmarks.filter(b => !b.parentId).length + dataStore.filteredGroups.length)
})
const focusBookmarkCount = computed(() => {
  return focusedGroup.value?.bookmarkIds?.length || 0
})

onUnmounted(() => {
  if (_searchTimer) clearTimeout(_searchTimer)
})

function toggleSettings() {
  // 仅在「即将打开」时 pushNavState 记未开态，后退能关；关闭时后退无意义不再 push。
  if (!ui.panels.settings) pushNavState()
  ui.panels.settings = !ui.panels.settings
}
function onTitleFocus(e: FocusEvent) {
  const target = e.target as HTMLElement
  const txt = target.textContent?.trim() || ''
  if (!txt || isUnnamed(txt)) {
    target.textContent = ''
    target.classList.remove('focus-title-unnamed')
  }
}

function onDblClick(e: MouseEvent) {
  if (ui.focusedGroupId && !(e.target as HTMLElement).closest('input, button, .focus-title-input, .panel-count')) {
    emit('exit-focus')
  }
}
</script>

<style scoped>
/* 分享只读态：标题 + 只读 chip + 保存按钮 */
.share-subject-title {
  font-weight: 600; font-size: 15px; letter-spacing: -0.3px;
  max-width: 40vw; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
.share-readonly-chip {
  flex-shrink: 0; font-size: 11px; font-weight: 600; line-height: 1;
  padding: 4px 8px; border-radius: 999px;
  color: var(--accent, #3B82F6); background: var(--bg-alt, #f3f4f6);
  border: 1px solid var(--border-light, #e5e7eb);
}
.share-save-btn { white-space: nowrap; }
</style>
