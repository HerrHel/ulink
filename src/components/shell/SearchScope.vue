<template>
  <!-- 搜索默认看全部书签；当前停在某个分类时，给一个只看该分类的切换 -->
  <div v-if="show" class="search-scope" role="group" :aria-label="t('search.scope')" data-testid="lv-search-scope">
    <button type="button" class="search-scope-btn" :class="{ active: !ui.searchInCat }" :aria-pressed="!ui.searchInCat" data-testid="lv-scope-all" @click="ui.searchInCat = false">
      <span class="search-scope-name">{{ t('search.scopeAll') }}</span> <span class="search-scope-n">{{ counts.all }}</span>
    </button>
    <button type="button" class="search-scope-btn" :class="{ active: ui.searchInCat }" :aria-pressed="ui.searchInCat" data-testid="lv-scope-cat" @click="ui.searchInCat = true">
      <span class="search-scope-name">{{ t('search.scopeCat', { name: catLabel(dataStore.categoryMap[ui.curCat]) }) }}</span> <span class="search-scope-n">{{ counts.cat }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { CAT_ALL } from '../../config/constants.js'
import { catLabel } from '../../utils.js'
import { t } from '../../i18n/index.js'

const ui = useUIStore()
const dataStore = useDataStore()
const show = computed(() => !!ui.searchQuery.trim() && ui.curCat !== CAT_ALL && !ui.focusedGroupId && !ui.shareMode)
const counts = computed(() => dataStore.searchScopeCounts)
</script>

<style scoped>
.search-scope { display: flex; gap: 4px; margin: 0 0 10px; min-width: 0; }
.search-scope-btn {
  display: inline-flex; align-items: center; gap: 6px; min-width: 0;
  padding: 5px 10px; border: none; border-radius: var(--radius-base);
  background: none; color: var(--text-secondary);
  font-family: inherit; font-size: var(--fs-xs); cursor: pointer;
}
.search-scope-btn.active { background: var(--accent-light); color: var(--accent); font-weight: 600; }
.search-scope-name { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.search-scope-n { font-variant-numeric: tabular-nums; opacity: 0.75; }
@media (hover: hover) and (pointer: fine) {
  .search-scope-btn:not(.active):hover { background: var(--surface-hover); color: var(--text); }
}
@media (pointer: coarse) { .search-scope-btn { min-height: 36px; } }
</style>
