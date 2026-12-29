<template>
  <!-- 底部折叠区：查看完整参数对比表 -->
  <div class="pur-compare-toggle-wrapper">
    <button type="button" class="pur-toggle-btn" @click="open = !open">
      <span>{{ open ? t('purchase.hideFullCompare') : t('purchase.viewFullCompare') }}</span>
      <span class="pur-toggle-arrow" :class="{ open }">▾</span>
    </button>

    <!-- 详细对比表（折叠内容） -->
    <div v-if="open" class="pur-compare" data-testid="purchase-compare">
      <div class="pur-compare-head">
        <span>{{ t('purchase.compareTitle') }}</span>
        <span
          v-for="col in cols"
          :key="col.id"
          class="pur-compare-col"
          :class="{ current: isCurrent(col) }"
        >
          {{ col.name }}
        </span>
      </div>
      <template v-for="(group, gi) in groups" :key="group.key">
        <div class="pur-compare-group">{{ t(`purchase.featureGroups.${group.key}`) }}</div>
        <div v-for="f in group.rows" :key="f.key" class="pur-compare-row">
          <span class="pur-compare-label">{{ t(`purchase.features.${f.key}`) }}</span>
          <span
            v-for="col in cols"
            :key="col.id"
            class="pur-compare-val"
            :class="{ current: isCurrent(col), off: !col.features[f.key] }"
          >
            {{ fmtFeature(f.key, col.features[f.key], isZh) }}
          </span>
        </div>
        <div v-if="gi < groups.length - 1" class="pur-compare-gap"></div>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
/** 收银台底部「完整参数对比」折叠表 */
import { computed, ref } from 'vue'
import { t } from '../../../i18n/index.js'
import type { PlanRow } from '../../../composables/domain/usePurchasePlans.js'
import { buildCompareCols, buildCompareGroups, fmtFeature, isSamePlanTier, type CompareCol } from '../../../lib/purchasePlans.js'

const props = defineProps<{ plans: PlanRow[]; currentPlanId?: string; isZh?: boolean }>()

const open = ref(false)
const cols = computed(() => buildCompareCols(props.plans))
const isCurrent = (col: CompareCol) => col.planIds.some((id) => isSamePlanTier(id, props.currentPlanId))
const groups = computed(() => buildCompareGroups(cols.value))
</script>

<style scoped>
/* ── 完整参数对比折叠区 ── */
.pur-compare-toggle-wrapper {
  margin-top: 20px;
}
.pur-toggle-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 10px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font: inherit;
  font-size: var(--fs-xs, 0.75rem);
  font-weight: 500;
  cursor: pointer;
  transition: color 0.15s ease;
  margin-bottom: 12px;
}
.pur-toggle-btn:hover {
  color: var(--text);
}
.pur-toggle-arrow {
  display: inline-block;
  transition: transform 0.2s ease;
}
.pur-toggle-arrow.open {
  transform: rotate(180deg);
}

.pur-compare {
  border: 1px solid var(--border);
  border-radius: var(--radius-base, 8px);
  overflow: hidden;
  font-size: var(--fs-xs, 0.75rem);
  background: var(--surface);
}
.pur-compare-head,
.pur-compare-row {
  display: grid;
  grid-template-columns: 1.5fr repeat(v-bind(cols.length), 1fr);
  align-items: center;
  gap: 6px;
  padding: 8px 14px;
}
.pur-compare-head {
  background: var(--bg-alt);
  font-weight: 600;
  color: var(--text);
}
.pur-compare-col {
  text-align: center;
}
.pur-compare-col.current {
  color: var(--accent);
}
.pur-compare-group {
  padding: 10px 14px 4px;
  font-size: var(--fs-2xs, 0.72rem);
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  color: var(--text-muted);
}
.pur-compare-row {
  border-top: 1px solid var(--border-light);
}
.pur-compare-label {
  color: var(--text-secondary);
}
.pur-compare-val {
  text-align: center;
  font-variant-numeric: tabular-nums;
  color: var(--text);
}
.pur-compare-val.current {
  color: var(--accent);
  font-weight: 600;
}
.pur-compare-val.off {
  color: var(--text-muted);
}
.pur-compare-gap {
  height: 4px;
}

</style>
