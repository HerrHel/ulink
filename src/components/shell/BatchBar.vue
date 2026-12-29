<template>
  <div class="batch-bar" :class="{ show: uiStore.batchMode }">
    <span class="batch-count">{{ tN('batch.selected', uiStore.batchSelected.length) }}</span>
    <button class="btn btn-ghost btn-sm" @click.stop="selectAll">{{ t('batch.selectAll') }}</button>
    <span class="flex-1"></span>
    <button class="btn btn-secondary btn-sm" @click.stop="cancel">{{ t('common.cancel') }}</button>
  </div>
</template>

<script setup lang="ts">
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { t, tN } from '../../i18n/index.js'

const dataStore = useDataStore()
const uiStore = useUIStore()

function selectAll() {
  // 与 uiStore.selectAllBatch 同口径：批量集合只收顶层可见卡 + 组。
  // filteredBookmarks 含 parentId 子书签（列表展开时可见但属从属卡），
  // 直接全选会导致「已选 N」大于可见卡片数，并连带删除/移动肉眼看不见的子书签。
  const filtered = dataStore.filteredBookmarks.filter(b => !b.parentId)
  const groups = dataStore.filteredGroups
  const allIds = filtered.map(b => b.id).concat(groups.map(g => 'group:' + g.id))
  const selected = uiStore.batchSelection
  const allSelected = allIds.length > 0 && selected.size >= allIds.length && allIds.every(id => selected.has(id))
  uiStore.batchSelected = allSelected ? [] : allIds
}

function cancel() {
  uiStore.batchMode = false
  uiStore.batchSelected.splice(0)
}
</script>
