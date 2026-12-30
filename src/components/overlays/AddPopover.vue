<template>
  <div class="popover-mask" :class="{ 'popover-mask-visible': isMobileDevice && sheetEnter }" v-show="visible" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <div class="popover-card" :class="cardClasses" :style="cardStyle" @click.stop>
      <!-- 类型切换标签 -->
      <div class="popover-tabs">
        <button class="popover-tab" :class="{ active: tab === 'bm' }" @click="switchTab('bm')">{{ t('search.bookmarks') }}</button>
        <button class="popover-tab" :class="{ active: tab === 'group' }" @click="switchTab('group')">{{ t('group.group') }}</button>
      </div>
      <!-- 搜索栏 -->
      <div class="popover-search-row">
        <input ref="searchInputRef" type="text" class="form-input" v-model="query"
               :placeholder="tab === 'bm' ? t('addPopover.searchBookmarks') : t('addPopover.searchGroups')"
               :aria-label="tab === 'bm' ? t('addPopover.searchBookmarks') : t('addPopover.searchGroups')" autocomplete="off">
        <button class="btn btn-ghost btn-sm" @click="close">{{ t('common.cancel') }}</button>
        <button v-if="tab === 'bm'" class="btn btn-primary btn-sm" @click="onAddNew">+ {{ t('addPopover.new') }}</button>
      </div>
      <!-- 结果列表 -->
      <div class="popover-results">
        <!-- 书签结果 -->
        <template v-if="tab === 'bm'">
          <div v-if="!bookmarkResults.length" class="popover-result popover-empty">
            {{ query ? t('addPopover.noMatch') : t('addPopover.typeToSearch') }}
          </div>
          <div v-for="b in bookmarkResults" :key="b.id" class="popover-result"
               @click="onSelectBm(b.id)">
            <img loading="lazy" decoding="async" :src="b.icon || favicon(b.url)" alt="" @error="onFaviconError($event, displayText(b.title) || displayText(b.url))">
            <span class="pr-name">{{ displayText(b.title) }}</span>
            <span class="pr-url">{{ domain(b.url) }}</span>
          </div>
        </template>
        <!-- 组结果 -->
        <template v-else>
          <div v-if="!groupResults.length" class="popover-result popover-empty">
            {{ query ? t('addPopover.noGroupMatch') : t('addPopover.typeToSearch') }}
          </div>
          <div v-for="g in groupResults" :key="g.id" class="popover-result"
               @click="onSelectGroup(g.id)">
            <img v-if="g.icon" loading="lazy" decoding="async" :src="g.icon" alt="" class="pr-img">
            <span v-else class="pr-icon-fallback" aria-hidden="true" v-html="I.note"></span>
            <span class="pr-name">{{ displayText(g.name) || t('cards.unnamedGroup') }}</span>
            <span class="pr-meta">{{ tN('count.bookmarks', g.bookmarkIds?.length || 0) }}</span>
          </div>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick, onUnmounted } from 'vue'
import { useAppStore } from '../../stores/app.js'
import { useUIStore } from '../../stores/ui.js'
import { favicon, domain, faviconInitials, displayText } from '../../utils.js'
import { addToGroupDirect, addGroupRefToGroup } from '../../composables/domain/useGroup.js'
import { openBmModal, bmForm } from '../../composables/domain/useBookmark.js'
import { I } from '../../config/icons.js'
import { t, tN } from '../../i18n/index.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'

const store = useAppStore()
const uiStore = useUIStore()
const visible = ref(false)
const query = ref('')
const tab = ref('bm')
const searchInputRef = ref<HTMLInputElement | null>(null)
const sheetEnter = ref(false)
let _closeTimer: ReturnType<typeof setTimeout> | null = null

// favicon 加载失败时降级为首字母占位，避免破图
function onFaviconError(e: Event, name?: string) {
  const img = e.target as HTMLImageElement
  if (!img.dataset.fallback) {
    img.dataset.fallback = '1'
    img.src = faviconInitials(name)
  }
}

const isMobileDevice = computed(() => uiStore.isMobile)

const cardClasses = computed(() => ({
  'popover-sheet': isMobileDevice.value,
  'popover-sheet-enter': isMobileDevice.value && sheetEnter.value
}))

/** 卡片定位样式（桌面端跟随按钮，移动端为底部弹出） */
const cardStyle = computed(() => {
  if (isMobileDevice.value) return {}
  const t = store._addPopoverTrigger
  if (!t) return { top: '80px', left: '50%', transform: 'translateX(-50%)' }
  const maxLeft = window.innerWidth - 370
  const maxTop = window.innerHeight - 370
  return {
    top: Math.max(8, Math.min(t.top + 4, maxTop)) + 'px',
    left: Math.max(8, Math.min(t.left, maxLeft)) + 'px',
    transform: 'none'
  }
})

/** 书签搜索结果（密文不进匹配：锁定态遗留密文按 displayText 语义过滤为空，防假阳性+乱码） */
const bookmarkResults = computed(() => {
  const q = query.value.toLowerCase()
  let results = store.bookmarks.filter(b => !b.deletedAt)
  if (q) results = results.filter(b =>
    displayText(b.title).toLowerCase().includes(q) ||
    displayText(b.url).toLowerCase().includes(q) ||
    displayText(b.notes || '').toLowerCase().includes(q)
  )
  return results.slice(0, 20)
})

/** 组搜索结果 —— 排除当前目标组自身且排除已软删除组 */
const groupResults = computed(() => {
  const q = query.value.toLowerCase()
  let results = store.siblingGroups.filter(g => !g.deletedAt)
  if (store.addToGid) results = results.filter(g => g.id !== store.addToGid)
  if (q) results = results.filter(g =>
    displayText(g.name || '').toLowerCase().includes(q)
  )
  return results.slice(0, 20)
})

/** 监听 store.overlays.addPopover，驱动弹窗显隐 */
watch(() => store.overlays.addPopover, (v) => {
  if (v) {
    // 打开 —— 先显示元素，下一帧触发入场动画
    if (_closeTimer) clearTimeout(_closeTimer)
    visible.value = true
    query.value = ''
    tab.value = 'bm'
    if (isMobileDevice.value) {
      nextTick(() => {
        requestAnimationFrame(() => {
          sheetEnter.value = true
          searchInputRef.value?.focus()
        })
      })
    } else {
      nextTick(() => {
        searchInputRef.value?.focus()
      })
    }
  } else {
    // 关闭 —— 先触发离场动画，等动画结束后隐藏
    if (isMobileDevice.value) {
      sheetEnter.value = false
      _closeTimer = setTimeout(() => {
        visible.value = false
      }, 300)
    } else {
      visible.value = false
    }
  }
})

function switchTab(t: string) {
  tab.value = t
  query.value = ''
  nextTick(() => {
    searchInputRef.value?.focus()
  })
}

function show(targetGid: string) {
  visible.value = true
  store.addToGid = targetGid
  query.value = ''
}

function close() {
  store.overlays.addPopover = false
  store.addToGid = null
  store._addPopoverTrigger = null
}

// 根因：裸 @click=close 在「弹窗内框选文本、拖到遮罩上松开」时会被判定为点击外部而误关，
// 导致输入内容丢失。统一走 useMaskClose（mousedown 记录起点 + click 判定）防误触。
const { onMaskMouseDown, onMaskClick } = useMaskClose(close)

function onSelectBm(bmId: string) {
  if (bmId && store.addToGid) {
    addToGroupDirect(bmId, store.addToGid)
    close()
  }
}

function onSelectGroup(refGid: string) {
  if (refGid && store.addToGid) {
    addGroupRefToGroup(refGid, store.addToGid)
    close()
  }
}

function onAddNew() {
  if (!store.addToGid) return
  store.saveToGroup = store.addToGid
  openBmModal(undefined)
  bmForm.addToGroupMode = true
  close()
}

onUnmounted(() => {
  if (_closeTimer) clearTimeout(_closeTimer)
})

defineExpose({ show, close })
</script>
