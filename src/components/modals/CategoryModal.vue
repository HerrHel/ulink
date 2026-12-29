<template>
  <div class="modal-mask" role="dialog" aria-modal="true" :aria-label="t('modal.category.ariaLabel')" id="catModal" :class="{ open: store.modals.category }" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <div class="modal">
      <div class="modal-head">
        <h2>{{ isVault ? t('modal.category.manageVault') : t('modal.category.manage') }}</h2>
        <button v-if="!isVault" class="btn btn-sm btn-ghost" data-testid="btnVaultEntry" style="margin-right:auto" @click="onVaultEntry">
          <span aria-hidden="true" v-html="I.lock"></span> {{ t('vault.privateSpace') }}
        </button>
        <button class="modal-close" @click="onClose" :title="t('common.close')" :aria-label="t('common.close')" v-html="I.close"></button>
      </div>
      <div class="modal-body">
        <div class="cat-add-row flex-center gap-2 mb-3">
          <input type="text" class="form-input flex-1" v-model="newName" ref="newNameRef" :placeholder="t('modal.category.newName')" :aria-label="t('modal.category.newName')" @keydown.enter="onAddCat">
          <button class="btn btn-primary btn-sm" @click="onAddCat">{{ t('common.add') }}</button>
        </div>
        <div class="cat-sort-list" ref="catListRef">
          <div class="cat-list-item cat-no-drag">
            <span class="flex-1">{{ uncategorizedCat.name }}</span>
          </div>
          <div v-for="cat in sortableList" :key="cat.id" class="cat-list-item" :data-cat-id="cat.id">
            <span class="cat-drag-handle" aria-hidden="true" v-html="I.grip"></span>
            <template v-if="editingId === cat.id">
              <input class="form-input flex-1 form-input-sm" v-model="editingName" :aria-label="t('modal.category.name')" @keydown.enter="confirmRename" @keydown.escape="cancelRename" :ref="setEditInputRef">
              <button class="btn btn-primary btn-sm" @click="confirmRename" :title="t('modal.category.confirmRename')" v-html="I.listCheck"></button>
            </template>
            <template v-else>
              <span class="flex-1">{{ displayText(cat.name) }}</span>
              <button class="btn-xs icon-xs" @click="startRename(cat)" :title="t('common.edit')" v-html="I.edit"></button>
              <button class="btn-xs btn-danger icon-xs" @click="onDelete(cat.id)" :title="t('common.delete')" v-html="I.trash"></button>
            </template>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue'
import { useAppStore } from '../../stores/app.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useVaultStore } from '../../stores/vault.js'
import { useVault } from '../../composables/domain/useVault.js'
import { addNewCategory, displayText } from '../../utils.js'
import { toast, showConfirm } from '../../lib/toast.js'
import { I } from '../../config/icons.js'
import { useInlineRename } from '../../composables/ui/useInlineRename.js'
import { useMobileDragReorder } from '../../composables/interaction/useMobileDragReorder.js'
import { CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import type { Category } from '../../types.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'
import { t } from '../../i18n/index.js'

const store = useAppStore()
const dataStore = useDataStore()
const uiStore = useUIStore()
const vaultStore = useVaultStore()
const newName = ref('')
const newNameRef = ref<HTMLInputElement | null>(null)
const { editingId, editingName, setEditInputRef, startRename, confirmRename, cancelRename } = useInlineRename(store, 'renameCategory')
const catListRef = ref<HTMLElement | null>(null)

// 当前是否在私密空间数据集（决定标题与"移入私密"按钮/入口可见性）
const isVault = computed(() => uiStore.curSpace === 'vault')

const uncategorizedCat = computed(() => {
  const cat = dataStore.categoryMap[CAT_UNCATEGORIZED]
  if (!cat || cat.name === '未分类' || cat.name === 'Uncategorized') {
    return { id: CAT_UNCATEGORIZED, name: t('cat.uncategorized') }
  }
  return { id: CAT_UNCATEGORIZED, name: displayText(cat.name) }
})

const sortableList = ref<Category[]>([])

watch(() => store.modals.category, (open) => {
  if (open) nextTick(() => newNameRef.value?.focus())
}, { immediate: true })

watch(() => dataStore.selectableCategories, (val) => {
  sortableList.value = val.filter(c => c.id !== CAT_UNCATEGORIZED).map(c => ({ ...c }))
}, { immediate: true, deep: true })

// ── 拖拽排序：复用移动端通用实现 ──
useMobileDragReorder(catListRef, sortableList, {
  enabled: computed(() => store.modals.category),
  handleSelector: '.cat-drag-handle',
  itemSelector: '.cat-list-item[data-cat-id]',
  placeholderClass: 'cat-list-item cat-placeholder',
  draggingClass: 'cat-dragging',
  // modal 带 transform 进出场动画 + overflow:hidden，fixed 被拖元素会被裁切 → 移到 body 跟手
  portalToBody: true,
  onReorder: (from, to) => {
    const moved = sortableList.value[from]
    if (!moved) return
    const arr = sortableList.value.slice()
    arr.splice(from, 1)
    const toIdx = to > from ? to - 1 : to
    arr.splice(toIdx, 0, moved)
    sortableList.value = arr

    const special = dataStore.categories.filter(c => c.id === CAT_ALL || c.id === CAT_UNCATEGORIZED)
    // B-11：写 order/updatedAt + dirty/track，保证跨设备 pull 能应用顺序
    dataStore.reorderCategories([...special, ...arr])
    store.debouncedSave()
    toast(t('modal.category.orderUpdated'))
  }
})

function onClose() { store.modals.category = false }
const { onMaskMouseDown, onMaskClick } = useMaskClose(onClose)

/** 私密空间入口：未启用保险柜 → 弹设置；已启用未解锁 → 弹解锁（解锁成功后 App.vue 接 switchSpace，进私密后自动关本弹窗） */
async function onVaultEntry() {
  // 首屏可能尚未登录，另一设备已建的保险柜要在进入时再查一次。
  if (!vaultStore.isVaultEnabled) {
    await useVault().checkVaultStatus()
    if (!store.modals.category) return
  }
  if (!vaultStore.isVaultEnabled) {
    uiStore.modals.vaultSetup = true
    return
  }
  if (vaultStore.isVaultUnlocked) {
    store.modals.category = false
    void dataStore.switchSpace('vault')
    return
  }
  // 关分类弹窗避免进私密后还有遮挡；解锁成功后 App.vue 切空间
  store.modals.category = false
  uiStore.modals.vaultUnlock = true
}

function onAddCat() {
  // FIX(repro): 新分类 order=计数恒排列表末尾，分类多时被 50vh 折叠区裁掉——
  // 添加成功后滚动到列表末尾让新分类立即可见
  if (addNewCategory(newName.value, store)) {
    newName.value = ''
    nextTick(() => catListRef.value?.lastElementChild?.scrollIntoView({ block: 'nearest' }))
  }
}

function onDelete(id: string) {
  const cat = dataStore.categoryMap[id]
  const catName = displayText(cat?.name) || t('modal.category.thisCat')
  const bmCount = dataStore.bookmarks.filter(b => !b.deletedAt && b.categoryId === id).length
  const grpCount = dataStore.siblingGroups.filter(g => !g.deletedAt && g.categoryId === id).length
  const totalCount = bmCount + grpCount
  const msg = totalCount > 0
    ? t('modal.category.deleteWithMove', { name: catName, n: totalCount })
    : t('modal.category.confirmDelete', { name: catName })
  showConfirm(msg, true).then(ok => {
    if (!ok) return
    if (uiStore.curCat === id) {
      uiStore.curCat = 'all'
    }
    store.deleteCategory(id)
    store.save()
    toast(t('modal.category.deleted'))
  })
}
</script>


