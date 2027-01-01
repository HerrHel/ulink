<template>
  <div class="modal-mask" data-testid="lv-bm-modal" role="dialog" aria-modal="true" :aria-label="t('modal.bookmark.ariaLabel')" :class="{ open: bmForm.isOpen, 'has-child-modal': childModalOpen }" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <div class="modal">
      <div class="modal-head">
        <!-- 普通新建：标题即类型切换（新建书签 / 新建笔记），不另加控件 -->
        <h2 v-if="isPlainCreate" class="bm-type-tabs">
          <button type="button" class="bm-type-tab active" aria-pressed="true" data-testid="lv-bm-type-bookmark">{{ t('filter.newBookmark') }}</button>
          <button type="button" class="bm-type-tab" aria-pressed="false" data-testid="lv-bm-type-note" @click="onSwitchToNote">{{ t('filter.newGroup') }}</button>
        </h2>
        <h2 v-else>{{ bmForm.isEdit ? t('ctx.editBookmark') : bmForm.addToGroupMode ? t('modal.bookmark.addToGroupNew') : t('modal.bookmark.addChildBm') }}</h2>
        <button class="modal-close" @click="onClose" :title="t('common.close')" :aria-label="t('common.close')" v-html="I.close"></button>
      </div>
      <div class="modal-body" ref="modalBodyRef">
        <div class="form-group">
          <div class="bm-url-header">
            <label class="form-label" for="bmUrl">{{ t('ctx.url') }} *</label>
            <button
              v-if="canAiFetch"
              type="button"
              class="btn-ai-fetch"
              :class="{ loading: bmForm.isAiFetching, success: aiFetchDone }"
              :disabled="bmForm.isAiFetching"
              @click="onTriggerAiFetch"
              :title="aiTrialLeft !== null ? t('modal.bookmark.aiRefineHint') : t('modal.bookmark.aiFetchHint')"
              data-testid="lv-bm-ai-fetch"
            >
              <span class="ai-sparkle-icon" v-html="aiFetchDone ? I.check : I.sparkle"></span>
              <span>{{ aiFetchLabel }}</span>
            </button>
          </div>
          <input
            type="text"
            class="form-input"
            id="bmUrl"
            data-testid="lv-bm-url"
            v-model="bmForm.url"
            :placeholder="t('modal.bookmark.urlPlaceholder')"
            @input="onUrlInput"
            @keydown.enter="onSave"
            autocomplete="off"
            ref="urlRef"
          >
        </div>
        <div class="form-group">
          <label class="form-label" for="bmTitle">{{ t('modal.bookmark.siteName') }}</label>
          <input
            type="text"
            class="form-input"
            id="bmTitle"
            data-testid="lv-bm-title"
            v-model="bmForm.title"
            :placeholder="titlePlaceholder"
            @input="onTitleInput"
            @keydown.enter="onSave"
            ref="titleRef"
          >
        </div>
        <div v-if="aiSuggestionText" class="ai-suggest-bar">
          <span class="ai-suggest-icon"></span>
          <span class="ai-suggest-text">{{ aiSuggestionText }}</span>
          <button class="btn btn-xs btn-primary" @click="onApplyAi">{{ t('modal.bookmark.applyAi') }}</button>
          <button class="btn btn-xs btn-ghost" @click="onDismissAi">{{ t('modal.bookmark.dismissAi') }}</button>
        </div>
        <div class="form-group">
          <label class="form-label" for="bmCategoryId">{{ t('modal.bookmark.category') }}</label>
          <select class="form-select" id="bmCategoryId" v-model="bmForm.categoryId" @change="onCategoryChange">
            <option v-for="cat in categoryOptions" :key="cat.id" :value="cat.id">{{ catLabel(cat) }}</option>
          </select>
        </div>
        <div class="bm-more-toggle-wrap">
          <button
            type="button"
            class="bm-more-toggle-btn"
            data-testid="lv-bm-more-toggle"
            @click="showMore = !showMore"
            :aria-expanded="showMore"
          >
            <span>{{ showMore ? t('common.collapse') : t('common.more') }}</span>
            <span class="bm-more-chevron" :class="{ 'is-open': showMore }" aria-hidden="true" v-html="I.chevronDown"></span>
          </button>
        </div>
        <div v-show="showMore" class="bm-more-fields" data-testid="lv-bm-more-fields">
          <!-- 加密未开启或未解锁：两个字段都填不了，只占一行 -->
          <div v-if="!e2eFieldsOpen" class="form-group">
            <span class="form-label">{{ t('modal.bookmark.accountAndPassword') }}</span>
            <E2ELockOverlay disabled :hint="e2eHintBoth" @hint-click="onE2EHintClick" />
          </div>
          <div v-else class="form-row">
            <div class="form-group">
              <label class="form-label" for="bmUsername">{{ t('cards.account') }}</label>
              <input type="text" class="form-input" id="bmUsername" v-model="bmForm.username" :placeholder="t('modal.bookmark.username')" @keydown.enter="onSave">
              <div v-if="bmForm.candidateUsernames && bmForm.candidateUsernames.length > 1" class="candidate-users-row">
                <span class="cu-hint">{{ t('modal.bookmark.multiAccounts') }}:</span>
                <button
                  v-for="uname in bmForm.candidateUsernames"
                  :key="uname"
                  type="button"
                  class="cu-chip"
                  :class="{ active: bmForm.username === uname }"
                  @click="bmForm.username = uname"
                >
                  {{ uname }}
                </button>
              </div>
            </div>
            <div class="form-group">
              <label class="form-label" for="bmPassword">{{ t('cards.password') }}</label>
              <div class="pw-wrap">
                <input :type="bmForm.showPassword ? 'text' : 'password'" class="form-input pw-input" id="bmPassword" v-model="bmForm.password" :placeholder="t('cards.password')" @keydown.enter="onSave">
                <button class="pw-toggle" type="button" :title="bmForm.showPassword ? t('cards.hidePassword') : t('cards.showPassword')" @click="bmForm.showPassword = !bmForm.showPassword" v-html="bmForm.showPassword ? I.eyeOff : I.eye"></button>
              </div>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label" for="bmNotes">{{ t('modal.bookmark.notes') }}</label>
            <textarea ref="notesRef" class="form-textarea" id="bmNotes" v-model="bmForm.notes" :placeholder="t('modal.bookmark.notesPlaceholder')" @input="onNotesInput"></textarea>
          </div>
          <!-- 父级书签可搜索下拉框 -->
          <div class="form-group parent-select-wrap" ref="parentDropdownRef">
            <label class="form-label">{{ t('modal.bookmark.parent') }}</label>
            <button
              ref="parentTriggerRef"
              type="button"
              class="form-select parent-trigger"
              :class="{ 'is-open': parentDropdownOpen }"
              @click="toggleParentDropdown"
              @keydown.down.prevent="openParentDropdown"
              :aria-expanded="parentDropdownOpen"
              aria-haspopup="listbox"
            >
              <span class="parent-trigger-text">{{ selectedParentLabel }}</span>
              <span class="parent-chevron" aria-hidden="true" v-html="I.chevronDown" />
            </button>
            <Teleport to="body">
              <div
                v-if="parentDropdownOpen"
                ref="parentMenuRef"
                class="parent-dropdown"
                :style="parentDropdownStyle"
                role="listbox"
              >
                <div class="parent-search-wrap">
                  <input
                    ref="parentSearchRef"
                    type="text"
                    class="parent-search-input"
                    v-model="parentSearchQuery"
                    :placeholder="t('modal.bookmark.parentSearchPlaceholder')"
                    @keydown="onParentKeydown"
                    autocomplete="off"
                  />
                </div>
                <div class="parent-options-list" ref="parentListRef">
                  <!-- 「无」选项（搜索时仅在包含或全匹配时显示） -->
                  <div
                    v-if="showNoneOption"
                    class="parent-option"
                    :class="{ 'is-selected': !bmForm.parentId, 'is-active': parentActiveIdx === 0 }"
                    data-opt-idx="0"
                    @click="selectParent(null)"
                    @mouseenter="parentActiveIdx = 0"
                    role="option"
                    :aria-selected="!bmForm.parentId"
                  >
                    <span class="parent-opt-title">{{ t('common.none') }}</span>
                  </div>
                  <!-- 排序+过滤后的父级列表 -->
                  <div
                    v-for="(b, idx) in filteredParentOptions"
                    :key="b.id"
                    class="parent-option"
                    :class="{ 'is-selected': bmForm.parentId === b.id, 'is-active': parentActiveIdx === idx + 1 }"
                    :data-opt-idx="idx + 1"
                    @click="selectParent(b.id)"
                    @mouseenter="parentActiveIdx = idx + 1"
                    role="option"
                    :aria-selected="bmForm.parentId === b.id"
                  >
                    <img
                      v-if="b.icon"
                      :src="b.icon"
                      class="parent-opt-icon"
                      alt=""
                      loading="lazy"
                      @error="(e) => ((e.target as HTMLImageElement).style.display = 'none')"
                    />
                    <span v-else class="parent-opt-icon-placeholder" />
                    <div class="parent-opt-info">
                      <span class="parent-opt-title">{{ displayText(b.title) || b.url || t('common.unnamed') }}</span>
                      <span v-if="domain(b.url)" class="parent-opt-domain">{{ domain(b.url) }}</span>
                    </div>
                    <span v-if="bmForm.parentId === b.id" class="parent-opt-check" v-html="I.check" />
                  </div>
                  <div v-if="filteredParentOptions.length === 0 && !showNoneOption" class="parent-no-results">
                    {{ t('common.noResults') }}
                  </div>
                </div>
              </div>
            </Teleport>
          </div>
          <div class="form-group">
            <label class="form-label" for="bmIcon">{{ t('modal.bookmark.customIcon') }}</label>
            <div class="icon-input-row">
              <input type="url" class="form-input" id="bmIcon" v-model="bmForm.icon" :placeholder="t('modal.bookmark.iconUrlPlaceholder')" @input="onPreviewIconUrl" @keydown.enter="onSave">
              <div class="icon-thumbs" v-show="bmForm.logoPreviewVisible || bmForm.iconPreviewVisible">
                <img v-if="bmForm.logoPreviewVisible" :src="bmForm.logoPreviewUrl" class="icon-thumb" :class="{ active: bmForm.icon === bmForm.logoPreviewUrl }" @click="useFaviconAsIcon" :title="t('modal.bookmark.useFavicon')">
                <img v-if="bmForm.iconPreviewVisible && bmForm.iconPreviewUrl !== bmForm.logoPreviewUrl" :src="bmForm.iconPreviewUrl" class="icon-thumb active" :title="t('modal.bookmark.currentIcon')">
              </div>
            </div>
            <button class="btn btn-ghost btn-sm mt-1" v-show="bmForm.clearIconVisible" @click="onClearIcon">{{ t('modal.bookmark.clearIcon') }}</button>
          </div>
          <div class="form-group">
            <label class="form-label" for="bmIconDark">{{ t('modal.bookmark.customIconDark') }}</label>
            <div class="icon-input-row">
              <input type="url" class="form-input" id="bmIconDark" v-model="bmForm.iconDark" :placeholder="t('modal.bookmark.iconDarkUrlPlaceholder')" @keydown.enter="onSave">
              <div class="icon-thumbs" v-show="bmForm.iconDark">
                <img :src="bmForm.iconDark" class="icon-thumb active" :title="t('modal.bookmark.currentDarkIcon')">
              </div>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">{{ t('modal.bookmark.attributes') }}</label>
            <div class="check-group">
              <label v-for="attr in selectableAttrs" :key="attr.id" class="check-chip" :class="{ 'ai-highlight': bmForm.aiSuggestAttrIds.includes(attr.id) }">
                <input type="checkbox" :checked="bmForm.attributes[attr.id]"
                       @change="toggleAttr(attr.id, $event)">
                {{ displayText(attr.name) }}
              </label>
            </div>
          </div>
          <!-- 子书签列表（仅编辑模式且有子书签时显示） -->
          <div v-if="childBookmarks.length > 0" class="form-group">
            <label class="form-label">{{ t('modal.bookmark.childCount', { n: childBookmarks.length }) }}</label>
            <div class="child-bookmarks-list">
              <span v-for="child in childBookmarks" :key="child.id" class="group-inline-card">
                <img loading="lazy" decoding="async" v-if="child.icon" :src="child.icon" alt="">
                <span class="gic-name" :title="displayText(child.title) || child.url">{{ displayText(child.title) || child.url }}</span>
                <span class="gic-edit-btn" :title="t('modal.bookmark.editChildBm')" @click.stop="onEditChild(child.id)" v-html="I.edit"></span>
                <span class="gic-remove" :title="t('modal.bookmark.deleteChildBm')" @click.stop="onDeleteChild(child.id)" v-html="I.trash"></span>
              </span>
            </div>
          </div>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn btn-secondary" @click="onClose">{{ t('common.cancel') }}</button>
        <button class="btn btn-primary" data-testid="lv-bm-save" :disabled="saving" @click="onSave">{{ bmForm.isEdit ? t('modal.bookmark.update') : t('common.save') }}</button>
      </div>
    </div>
    <!-- 子书签编辑弹窗（在父弹窗右侧并排显示，整体居中） -->
    <ChildBookmarkEditModal v-if="childModalOpen" :child-id="childModalId" @close="childModalOpen = false" />
  </div>
</template>

<script setup lang="ts">
import { computed, watch, nextTick, ref, onBeforeUnmount } from 'vue'
import { useAppStore } from '../../stores/app.js'
import { catLabel, displayText, domain } from '../../utils.js'
import { bmForm, closeBmModal, saveBm, isBmSaving, loadUnreadPassword, previewIconUrl, clearIcon, autoFetchFromUrl, triggerAiFetch, applyAiCategory, applyAiAttributes, dismissAiSuggestions, deleteBookmarkWithUndo } from '../../composables/domain/useBookmark.js'
import { I } from '../../config/icons.js'
import { ATTR_IS_GROUP } from '../../config/constants.js'
import { useE2E } from '../../composables/domain/useE2E.js'
import { useEntitlement } from '../../composables/domain/useEntitlement.js'
import E2ELockOverlay from '../ui/E2ELockOverlay.vue'
import ChildBookmarkEditModal from './ChildBookmarkEditModal.vue'
import { e2eFieldsOpen as e2eFieldsOpenLogic, e2eHintBoth as e2eHintBothLogic } from './e2eHintText.js'
import { selectableParents, selectableChildren, sortedParents, filterParents } from './bookmarkFormFilters.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'
import { createNoteAndFocus } from '../../composables/domain/useGroup.js'
import { showConfirm } from '../../lib/toast.js'
import { t } from '../../i18n/index.js'

const store = useAppStore()
const urlRef = ref<HTMLInputElement | null>(null)
const titleRef = ref<HTMLInputElement | null>(null)
const modalBodyRef = ref<HTMLElement | null>(null)
const e2e = useE2E()
// A6-004：仅「已启用且已解锁」才开放字段；hint 区分 setup / unlock
// 三态判定+文案复用 e2eHintText 纯模块（与 ChildBookmarkEditModal 同源单一真相防漂移）
const e2eFieldsOpen = computed(() => e2eFieldsOpenLogic({ enabled: e2e.isE2EEnabled.value, unlocked: e2e.isUnlocked.value }))
const e2eHintBoth = computed(() => e2eHintBothLogic({ enabled: e2e.isE2EEnabled.value, unlocked: e2e.isUnlocked.value }))
function onE2EHintClick() {
  if (e2e.isE2EEnabled.value && !e2e.isUnlocked.value) {
    store.modals.e2eUnlock = true
  } else if (!e2e.isE2EEnabled.value) {
    store.modals.e2eSetup = true
  }
}
watch(e2e.isUnlocked, (on) => { if (on) void loadUnreadPassword() })
// A2-004：按钮禁用；isBmSaving 非响应式，用本地 saving 包一层
const saving = ref(false)

const categoryOptions = computed(() => store.selectableCategories)
// A2-007：不展示软删属性
const selectableAttrs = computed(() =>
  store.selectableAttributes.filter(a => a.id !== ATTR_IS_GROUP)
)
const parentOptions = computed(() => selectableParents(store.bookmarks, bmForm.id, bmForm.parentId))

// ── 父级书签可搜索下拉框 ──
const parentSearchQuery = ref('')
const parentDropdownOpen = ref(false)
const parentSearchRef = ref<HTMLInputElement | null>(null)
const parentDropdownRef = ref<HTMLElement | null>(null)
const parentTriggerRef = ref<HTMLButtonElement | null>(null)
const parentMenuRef = ref<HTMLElement | null>(null)
const parentListRef = ref<HTMLElement | null>(null)
const parentActiveIdx = ref(-1)
const parentDropdownStyle = ref<Record<string, string>>({})

const sortedParentOptions = computed(() => sortedParents(parentOptions.value))
const filteredParentOptions = computed(() => filterParents(sortedParentOptions.value, parentSearchQuery.value))

const showNoneOption = computed(() => {
  const q = parentSearchQuery.value.trim().toLowerCase()
  if (!q) return true
  return t('common.none').toLowerCase().includes(q) || 'none'.includes(q)
})

const selectedParentLabel = computed(() => {
  if (!bmForm.parentId) return t('common.none')
  const found = parentOptions.value.find(b => b.id === bmForm.parentId) || store.bookmarkMap[bmForm.parentId]
  return found ? (displayText(found.title) || found.url || t('common.unnamed')) : t('common.none')
})

function updateParentDropdownPos() {
  const trigger = parentTriggerRef.value
  if (!trigger) return
  const rect = trigger.getBoundingClientRect()
  const vw = window.innerWidth
  const vh = window.innerHeight
  const width = Math.min(Math.max(rect.width, 240), vw - 16)
  const left = Math.max(8, Math.min(rect.left, vw - width - 8))
  const spaceBelow = vh - rect.bottom - 8
  const spaceAbove = rect.top - 8
  const preferUp = spaceBelow < 260 && spaceAbove > spaceBelow
  const style: Record<string, string> = {
    left: `${left}px`,
    width: `${width}px`,
  }
  if (preferUp) {
    style.bottom = `${vh - rect.top + 4}px`
    style.maxHeight = `${Math.max(140, Math.min(280, spaceAbove - 4))}px`
  } else {
    style.top = `${rect.bottom + 4}px`
    style.maxHeight = `${Math.max(140, Math.min(280, spaceBelow - 4))}px`
  }
  parentDropdownStyle.value = style
}

function openParentDropdown() {
  updateParentDropdownPos()
  parentDropdownOpen.value = true
  parentSearchQuery.value = ''
  parentActiveIdx.value = -1
  nextTick(() => parentSearchRef.value?.focus())
}

function toggleParentDropdown() {
  if (parentDropdownOpen.value) closeParentDropdown()
  else openParentDropdown()
}

function closeParentDropdown() {
  parentDropdownOpen.value = false
  parentSearchQuery.value = ''
  parentActiveIdx.value = -1
}

function selectParent(id: string | null) {
  bmForm.parentId = id
  onParentChange()
  closeParentDropdown()
}

function scrollActiveOptionIntoView() {
  nextTick(() => {
    const el = parentListRef.value?.querySelector(`[data-opt-idx="${parentActiveIdx.value}"]`) as HTMLElement | null
    el?.scrollIntoView({ block: 'nearest' })
  })
}

function onParentKeydown(e: KeyboardEvent) {
  const opts = filteredParentOptions.value
  const hasNone = showNoneOption.value
  const total = opts.length + (hasNone ? 1 : 0)
  if (e.key === 'ArrowDown') {
    e.preventDefault()
    if (total === 0) return
    if (parentActiveIdx.value === -1) {
      parentActiveIdx.value = hasNone ? 0 : 1
    } else {
      parentActiveIdx.value = Math.min(parentActiveIdx.value + 1, opts.length)
    }
    scrollActiveOptionIntoView()
  } else if (e.key === 'ArrowUp') {
    e.preventDefault()
    if (total === 0) return
    const minIdx = hasNone ? 0 : 1
    parentActiveIdx.value = Math.max(parentActiveIdx.value - 1, minIdx)
    scrollActiveOptionIntoView()
  } else if (e.key === 'Enter') {
    e.preventDefault()
    if (parentActiveIdx.value === 0 && hasNone) {
      selectParent(null)
    } else if (parentActiveIdx.value > 0) {
      const target = opts[parentActiveIdx.value - 1]
      if (target) selectParent(target.id)
    } else if (parentActiveIdx.value === -1) {
      if (opts.length > 0) {
        selectParent(opts[0].id)
      } else if (hasNone) {
        selectParent(null)
      }
    }
  } else if (e.key === 'Escape') {
    e.preventDefault()
    e.stopPropagation()
    closeParentDropdown()
    parentTriggerRef.value?.focus()
  }
}

watch(parentSearchQuery, () => {
  parentActiveIdx.value = -1
})

watch(() => bmForm.id, () => {
  closeParentDropdown()
})

function onParentOutsideClick(e: MouseEvent) {
  const target = e.target as Node
  if (parentDropdownRef.value?.contains(target) || parentMenuRef.value?.contains(target)) return
  closeParentDropdown()
}

watch(parentDropdownOpen, (open) => {
  if (open) {
    document.addEventListener('click', onParentOutsideClick, true)
    window.addEventListener('resize', updateParentDropdownPos)
    window.addEventListener('scroll', updateParentDropdownPos, true)
  } else {
    document.removeEventListener('click', onParentOutsideClick, true)
    window.removeEventListener('resize', updateParentDropdownPos)
    window.removeEventListener('scroll', updateParentDropdownPos, true)
  }
})

// 当前书签的子书签列表（仅编辑模式显示）
const childBookmarks = computed(() => {
  if (!bmForm.isEdit || !bmForm.id) return []
  return selectableChildren(store.bookmarks, bmForm.id)
})

const showMore = ref(false)

function shouldAutoExpandMore(): boolean {
  if (bmForm.isEdit) {
    return Boolean(
      (bmForm.username && bmForm.username.trim()) ||
      (bmForm.password && bmForm.password.trim()) ||
      (bmForm.notes && bmForm.notes.trim()) ||
      (bmForm.icon && bmForm.icon.trim()) ||
      (bmForm.iconDark && bmForm.iconDark.trim()) ||
      bmForm.parentId ||
      Object.values(bmForm.attributes || {}).some(Boolean) ||
      childBookmarks.value.length > 0
    )
  }
  return false
}

watch(showMore, (val) => {
  if (!val) closeParentDropdown()
})

const aiSuggestionText = computed(() => {
  const parts: string[] = []
  if (bmForm.aiSuggestCatId && bmForm.categoryId !== bmForm.aiSuggestCatId) {
    const cat = store.categoryMap[bmForm.aiSuggestCatId]
    if (cat) parts.push(t('modal.bookmark.aiSuggestCat', { name: displayText(cat.name) }))
  }
  if (bmForm.aiSuggestAttrIds.length) {
    const names = bmForm.aiSuggestAttrIds
      .filter(id => !bmForm.attributes[id])
      .map(id => displayText(store.attributeMap[id]?.name))
      .filter(Boolean)
    if (names.length) parts.push(t('modal.bookmark.aiSuggestAttrs', { names: names.join(t('modal.bookmark.aiSuggestAttrSep')) }))
  }
  return parts.length ? parts.join(t('modal.bookmark.aiSuggestSep')) : ''
})

function toggleAttr(attrId: string, event: Event) {
  const target = event.target as HTMLInputElement
  if (target.checked) bmForm.attributes[attrId] = true
  else delete bmForm.attributes[attrId]
  bmForm._userEditedAttrs = true
}

function onClose() { closeBmModal() }

/** 普通新建（非编辑 / 非子书签 / 非加入笔记）才显示「书签 / 笔记」切换 */
const isPlainCreate = computed(() => !bmForm.isEdit && !bmForm.addToGroupMode && !bmForm.parentId)
/** 表单里是否已有用户填写的内容（分类有默认值，不算） */
function hasDraft(): boolean {
  return [bmForm.url, bmForm.title, bmForm.username, bmForm.password, bmForm.notes, bmForm.icon, bmForm.iconDark]
    .some(v => typeof v === 'string' && v.trim() !== '')
}
/** 切到笔记：已填内容会丢，先确认；随后关闭弹窗，新建笔记并直接进入编辑 */
async function onSwitchToNote() {
  if (hasDraft() && !(await showConfirm(t('modal.bookmark.discardToNote')))) return
  closeBmModal()
  createNoteAndFocus()
}
const { onMaskMouseDown, onMaskClick } = useMaskClose(onClose)
async function onSave() {
  if (saving.value || isBmSaving()) return
  saving.value = true
  try { await saveBm() } finally { saving.value = false }
}

// ── 子书签编辑/删除 ──
const childModalOpen = ref(false)
const childModalId = ref<string>('')

function onEditChild(childId: string) {
  childModalId.value = childId
  childModalOpen.value = true
}

function onDeleteChild(childId: string) {
  deleteBookmarkWithUndo(childId, true)
}

function onPreviewIconUrl() { previewIconUrl() }
function onClearIcon() { clearIcon() }
function onCategoryChange() {
  bmForm._userEditedCategory = true
}
function onParentChange() {
  bmForm._userEditedParent = true
}
function onTitleInput() {
  if (bmForm.title.trim() !== (bmForm._autoTitle || '').trim()) {
    bmForm._userEditedTitle = true
  }
  if (!bmForm.title.trim()) {
    bmForm._userEditedTitle = false
  }
}
function onNotesInput() {
  if (bmForm.notes.trim() !== (bmForm._autoNotes || '').trim()) {
    bmForm._userEditedNotes = true
  }
  if (!bmForm.notes.trim()) {
    bmForm._userEditedNotes = false
  }
}
function onUrlInput() { autoFetchFromUrl() }
/** 认不出这一页的标题时，明确请用户写一个（留空只会存成域名） */
const titlePlaceholder = computed(() => {
  if (!bmForm.titleUnknown) return t('modal.bookmark.titlePlaceholder')
  return bmForm.isAiFetching ? t('modal.bookmark.titleReading') : t('modal.bookmark.titleUnknown')
})
const canAiFetch = computed(() => {
  const u = bmForm.url.trim()
  return u.length >= 4 && (u.startsWith('http://') || u.startsWith('https://') || u.includes('.'))
})
function onTriggerAiFetch() { triggerAiFetch(undefined, true) }
// 免费试用：自动预填只读网页，AI 提炼要点按钮；按钮上写明剩余试用次数（PRO / 未登录不显示次数）
const ent = useEntitlement()
const aiTrialLeft = computed<number | null>(() => {
  const v = ent.aiQuotaView.value
  return v.kind === 'trial' || v.kind === 'low' || v.kind === 'exhausted' ? v.remaining : null
})
const aiFetchDone = computed(() => bmForm.aiRefined || (aiTrialLeft.value === null && bmForm.aiFetchedSuccess))
const aiFetchLabel = computed(() => {
  if (bmForm.isAiFetching) return t('modal.bookmark.aiFetching')
  if (aiFetchDone.value) return t('modal.bookmark.aiFetched')
  if (aiTrialLeft.value !== null) return t('modal.bookmark.aiRefineBtn', { n: aiTrialLeft.value })
  return t('modal.bookmark.aiFetchBtn')
})
function useFaviconAsIcon() {
  bmForm.icon = bmForm.logoPreviewUrl
  bmForm.iconPreviewVisible = true
  bmForm.iconPreviewUrl = bmForm.logoPreviewUrl
  bmForm.clearIconVisible = true
}
function onApplyAi() {
  applyAiCategory()
  applyAiAttributes()
}
function onDismissAi() { dismissAiSuggestions() }

// Auto-focus URL input (or title input when editing) when modal opens
// 组件由 App.vue 的 v-if 在打开瞬间创建，isOpen 在 setup 时已为 true，必须 immediate。
watch(() => bmForm.isOpen, (open) => {
  if (open) {
    showMore.value = shouldAutoExpandMore()
    nextTick(() => {
      if (modalBodyRef.value) {
        modalBodyRef.value.scrollTop = 0
      }
      const target = bmForm.isEdit ? (titleRef.value || urlRef.value) : (urlRef.value || titleRef.value)
      target?.focus({ preventScroll: true })
    })
  } else {
    showMore.value = false
    closeParentDropdown()
  }
}, { immediate: true })

// 网页上选中的文字写进了备注：展开「更多」并滚到新加的那段，让用户看得到再保存
const notesRef = ref<HTMLTextAreaElement | null>(null)
watch(() => bmForm._revealNotes, async (n) => {
  if (!n) return
  showMore.value = true
  await nextTick()
  await nextTick() // 排在打开弹窗时「滚回顶部」之后
  const el = notesRef.value
  if (!el) return
  el.scrollIntoView?.({ block: 'center' })
  el.scrollTop = el.scrollHeight
}, { immediate: true })

onBeforeUnmount(() => {
  if (bmForm._fetchTimer) {
    clearTimeout(bmForm._fetchTimer)
    bmForm._fetchTimer = null
  }
  document.removeEventListener('click', onParentOutsideClick, true)
  window.removeEventListener('resize', updateParentDropdownPos)
  window.removeEventListener('scroll', updateParentDropdownPos, true)
})
</script>
