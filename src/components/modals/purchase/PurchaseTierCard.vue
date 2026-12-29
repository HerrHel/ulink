<template>
  <div
    class="pur-tier-card"
    :class="{
      'is-active': selected,
      'is-recommended': card.isRecommended,
      'is-current': card.isCurrent,
      'is-free': card.isFree,
    }"
    :data-testid="`plan-${card.planId}`"
    @click="emit('select', card)"
  >
    <!-- 卡片顶部：中文标题 + 徽标 + 单行副标 -->
    <div class="pur-card-header">
      <div class="pur-tier-name-row">
        <span class="pur-tier-name">{{ card.chineseName }}</span>
        <span v-if="card.badge" class="pur-tier-badge" :class="card.badgeClass">
          {{ card.badge }}
        </span>
      </div>
      <p class="pur-tier-desc">{{ card.desc }}</p>
    </div>

    <!-- 行动按钮（CTA 按钮在价格上方，未购显示「升级」，已购显示「续费」） -->
    <div class="pur-card-cta">
      <button
        type="button"
        class="pur-card-btn"
        :class="{
          'btn-primary-tier': !isUserPro && !card.isFree,
          'btn-renew-tier': isUserPro && !card.isFree,
          'btn-current-tier': card.isFree && isCurrentFree,
          'btn-free-downgrade': card.isFree && !isCurrentFree,
        }"
        :disabled="card.isFree && isCurrentFree"
        @click.stop="emit('subscribe', card)"
      >
        <span>{{ buttonLabel }}</span>
      </button>
    </div>

    <!-- 价格区域（紧随行动按钮下方，含划线原价与立省标签） -->
    <div class="pur-card-pricing">
      <div class="pur-price-main">
        <span class="pur-amount-num">{{ priceYuan(card.priceCents) }}</span>
        <span class="pur-period-tag">/ {{ card.periodLabel }}</span>
        <!-- 被比较价：按最低档（月付）订满同周期的真实合计，划掉展示 -->
        <del v-if="card.originalPrice" class="pur-original-price">¥{{ card.originalPrice }}</del>
      </div>
      <div v-if="card.baselineNote" class="pur-baseline-note">{{ card.baselineNote }}</div>

      <!-- 立省金额一眼看清 -->
      <div v-if="card.savingsText" class="pur-savings-row">
        <span class="pur-savings-tag">{{ card.savingsText }}</span>
      </div>

      <div class="pur-price-sub">
        <span v-if="card.perMonthText" class="pur-sub-unit">{{ card.perMonthText }}</span>
        <span v-else class="pur-sub-unit-empty">&nbsp;</span>
      </div>
    </div>

    <!-- 极简细分割线 -->
    <div class="pur-card-divider"></div>

    <!-- 特性分组标题 -->
    <div class="pur-features-heading">
      {{ card.isFree ? t('purchase.featuresStarter') : (isUserPro ? t('purchase.featuresProActive') : t('purchase.featuresPro')) }}
    </div>

    <!-- 特性列表（站点主题色勾号清单） -->
    <div class="pur-card-features">
      <div v-for="(item, fi) in card.bullets" :key="fi" class="pur-feature-item">
        <span class="pur-check-mark" aria-hidden="true">✓</span>
        <div class="pur-feature-content">
          <span class="pur-feature-line">
            <span class="pur-feature-text" :class="{ 'is-bold': item.highlight }">{{ item.text }}</span>
            <span v-if="item.value" class="pur-feature-value">{{ item.value }}</span>
          </span>
          <span v-if="item.sub" class="pur-feature-sub">{{ item.sub }}<span v-if="item.freeValue" class="pur-feature-free"> · {{ t('purchase.freeValue', { v: item.freeValue }) }}</span></span>
        </div>
      </div>
    </div>

    <!-- 卡片底注微说明 -->
    <div class="pur-card-footer-note">
      {{ card.footerNote }}
    </div>
  </div>
</template>

<script setup lang="ts">
/** 收银台单张套餐卡片（纯展示：数据由 lib/purchasePlans.ts 推导） */
import { computed } from 'vue'
import { t } from '../../../i18n/index.js'
import { priceYuan, type TierCardView } from '../../../lib/purchasePlans.js'

const props = defineProps<{
  card: TierCardView
  selected: boolean
  isUserPro: boolean
  isCurrentFree: boolean
}>()
const emit = defineEmits<{
  (e: 'select', card: TierCardView): void
  (e: 'subscribe', card: TierCardView): void
}>()

const buttonLabel = computed(() => {
  if (props.card.isFree) {
    return props.isCurrentFree ? t('purchase.current') : (t('purchase.freeTierTitle') || '体验套餐')
  }
  // 已拥有 PRO 会员的用户，在任何 PRO 档位均显示「续费」
  if (props.isUserPro) return t('purchase.renew') || '续费'
  return t('purchase.upgrade') || '升级'
})
</script>

<style scoped>
.pur-tier-card {
  position: relative;
  display: flex;
  flex-direction: column;
  padding: 22px 20px 20px;
  border-radius: var(--radius-md, 10px);
  background: var(--bg-card, var(--surface));
  border: 1px solid var(--border);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
  cursor: pointer;
  min-height: 480px;
}
.pur-tier-card:hover {
  border-color: var(--border-hover);
}

/* 选中高亮态（微描边，绝无浮夸光晕） */
.pur-tier-card.is-active {
  border-color: var(--accent);
  box-shadow: 0 0 0 1px var(--accent);
}

/* 推荐档（年付，使用站点品牌强调色） */
.pur-tier-card.is-recommended {
  border-color: var(--accent);
}

/* 卡片顶部中文名称与徽章 */
.pur-card-header {
  margin-bottom: 16px;
}
.pur-tier-name-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-height: 24px;
}
.pur-tier-name {
  font-size: var(--fs-md, 0.95rem);
  font-weight: 700;
  color: var(--text);
  letter-spacing: -0.01em;
}
.pur-tier-badge {
  padding: 2px 7px;
  border-radius: var(--radius-full);
  font-size: 11px;
  font-weight: 600;
  white-space: nowrap;
}
.pur-tier-badge.badge-recommended {
  background: var(--accent-light);
  border: 1px solid var(--accent);
  color: var(--accent);
}
.pur-tier-badge.badge-discount {
  background: var(--accent-light);
  border: 1px solid var(--accent);
  color: var(--accent);
}
.pur-tier-badge.badge-current {
  background: var(--bg-alt);
  border: 1px solid var(--border);
  color: var(--text-muted);
}
.pur-tier-badge.badge-test {
  background: var(--accent-light);
  color: var(--accent);
}
.pur-tier-desc {
  margin: 6px 0 0;
  font-size: var(--fs-xs, 0.75rem);
  color: var(--text-secondary);
  line-height: 1.45;
  min-height: 34px;
}

/* ── 行动按钮（CTA 位于价格上方，未购显示「升级」，已购显示「续费」） ── */
.pur-card-cta {
  margin-bottom: 18px;
}
.pur-card-btn {
  width: 100%;
  height: 38px;
  border-radius: var(--radius-sm, 6px);
  font: inherit;
  font-size: var(--fs-xs, 0.75rem);
  font-weight: 600;
  cursor: pointer;
  transition: var(--transition-fast);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  letter-spacing: 0.02em;
}
.pur-card-btn:active {
  transform: scale(0.99);
}

/* 升级按钮：使用站点品牌主色 */
.btn-primary-tier {
  border: 1px solid transparent;
  background: var(--accent);
  color: var(--text-on-accent, #ffffff);
}
.btn-primary-tier:hover {
  background: var(--accent-hover, var(--accent-dark));
  filter: brightness(1.08);
}
.btn-primary-tier:active {
  filter: brightness(0.95);
}

/* 续费按钮：已购套餐显示续费 */
.btn-renew-tier {
  border: 1px solid transparent;
  background: var(--accent);
  color: var(--text-on-accent, #ffffff);
}
.btn-renew-tier:hover {
  background: var(--accent-hover, var(--accent-dark));
  filter: brightness(1.08);
}

/* 当前方案按钮（免费版用户禁用态） */
.btn-current-tier {
  border: 1px solid var(--border);
  background: var(--surface-hover);
  color: var(--text-muted);
  cursor: default;
}

/* 免费版降级或未选按钮 */
.btn-free-downgrade {
  border: 1px solid var(--border);
  background: transparent;
  color: var(--text-secondary);
  cursor: default;
}

/* ── 价格区域（紧随行动按钮下方） ── */
.pur-card-pricing {
  margin-bottom: 16px;
}
.pur-price-main {
  display: flex;
  align-items: baseline;
  gap: 3px;
}
.pur-amount-num {
  font-size: 1.65rem;
  font-weight: 700;
  line-height: 1.1;
  color: var(--text);
  letter-spacing: -0.02em;
}
.pur-period-tag {
  font-size: var(--fs-xs, 0.75rem);
  color: var(--text-muted);
}
/* 原价划掉样式 */
.pur-original-price {
  font-size: var(--fs-sm, 0.82rem);
  color: var(--text-muted);
  text-decoration: line-through;
  margin-left: 6px;
  font-weight: 500;
}
/* 立省标签 */
.pur-savings-row {
  margin-top: 4px;
  min-height: 20px;
  display: flex;
  align-items: center;
}
.pur-baseline-note {
  font-size: 10.5px;
  line-height: 1.4;
  color: var(--text-muted);
  margin-top: 3px;
}
.pur-savings-tag {
  display: inline-flex;
  align-items: center;
  font-size: 11px;
  font-weight: 600;
  color: var(--accent);
  background: var(--accent-light);
  padding: 2px 7px;
  border-radius: var(--radius-xs, 4px);
}

.pur-price-sub {
  margin-top: 3px;
  min-height: 16px;
}
.pur-sub-unit {
  font-size: 11px;
  color: var(--text-muted);
}
.pur-sub-unit-empty {
  visibility: hidden;
}

.pur-card-divider {
  height: 1px;
  background: var(--border-light);
  margin-bottom: 16px;
}

/* ── 特性清单标题与项目（站点主题色勾号） ── */
.pur-features-heading {
  font-size: var(--fs-xs, 0.75rem);
  font-weight: 600;
  color: var(--text-secondary);
  margin-bottom: 12px;
}
.pur-card-features {
  display: flex;
  flex-direction: column;
  gap: 11px;
  margin-bottom: 20px;
  flex: 1; /* 吸底对齐底注 */
}
.pur-feature-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
.pur-check-mark {
  font-size: 13px;
  font-weight: 700;
  line-height: 1.35;
  color: var(--accent);
  flex-shrink: 0;
}
.pur-feature-content {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 1px;
}
.pur-feature-text {
  font-size: var(--fs-xs, 0.75rem);
  line-height: 1.4;
  color: var(--text);
}
.pur-feature-line {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.pur-feature-value {
  flex-shrink: 0;
  font-size: var(--fs-xs, 0.75rem);
  line-height: 1.4;
  font-weight: 600;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}
.pur-feature-text.is-bold {
  font-weight: 600;
}
.pur-feature-sub {
  font-size: 11px;
  line-height: 1.35;
  color: var(--text-muted);
}

/* 免费版额度：宽屏有免费卡并排对照，只在窄屏显示 */
.pur-feature-free {
  display: none;
}
@media (max-width: 720px) {
  .pur-feature-free {
    display: inline;
  }
  /* 免费卡收成网格下方的一行（PurchaseModal .pur-free-line） */
  .pur-tier-card.is-free {
    display: none;
  }
  .pur-tier-card {
    min-height: 0;
  }
  .pur-tier-desc {
    min-height: 0;
  }
}

/* 卡片底注微文字 */
.pur-card-footer-note {
  margin-top: auto;
  padding-top: 12px;
  border-top: 1px solid var(--border-light);
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.4;
}

</style>
