<template>
  <div class="pur-ok" role="status" data-testid="purchase-success">
    <div class="pur-ok-badge" aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">
        <path d="M5.5 12.5l4.3 4.3 8.7-9.3" pathLength="1" />
      </svg>
    </div>
    <h3 class="pur-ok-title">{{ t('purchase.successTitle') }}</h3>
    <p class="pur-ok-desc">{{ t('purchase.successDesc') }}</p>

    <dl v-if="order" class="pur-ok-receipt">
      <div>
        <dt>{{ t('purchase.successPlan') }}</dt>
        <dd>{{ planLabel(order.planId) }}</dd>
      </div>
      <div>
        <dt>{{ t('purchase.successPaid') }}</dt>
        <dd>{{ yen(order.amountCents) }} · {{ t(`purchase.channel.${order.channel}`) }}</dd>
      </div>
      <div v-if="expiry" class="is-key">
        <dt>{{ t('purchase.successUntil') }}</dt>
        <dd data-testid="purchase-success-until">{{ expiry }}</dd>
      </div>
    </dl>

    <button ref="btn" type="button" class="pur-ok-btn" data-testid="purchase-done" @click="emit('close')">
      {{ t('purchase.successDone') }}
    </button>
  </div>
</template>

<script setup lang="ts">
/** 支付成功回执：独占整个弹窗，写明买了什么、付了多少、会员到哪天 */
import { computed, onMounted, ref } from 'vue'
import { t, useI18n } from '../../../i18n/index.js'
import { planLabel, yen } from '../../../lib/purchasePlans.js'
import type { PaymentOrder } from '../../../composables/domain/usePayment.js'

/** expiresAt 只在权益刷新完成后传入，避免闪一下旧的到期日 */
const props = defineProps<{ order: PaymentOrder | null; expiresAt: string | null }>()
const emit = defineEmits<{ close: [] }>()
const { locale } = useI18n()
const btn = ref<HTMLButtonElement | null>(null)

const expiry = computed(() => {
  const d = new Date(props.expiresAt || NaN)
  if (Number.isNaN(d.getTime())) return ''
  return d.toLocaleDateString(locale.value.startsWith('zh') ? 'zh-CN' : 'en-US', { year: 'numeric', month: 'long', day: 'numeric' })
})

onMounted(() => btn.value?.focus({ preventScroll: true }))
</script>

<style scoped>
.pur-ok {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 40px 32px 32px;
  overflow-y: auto;
  text-align: center;
}
.pur-ok-badge {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 72px;
  height: 72px;
  margin-bottom: 20px;
  border-radius: 50%;
  background: var(--accent);
  color: var(--text-on-accent, #ffffff);
  box-shadow: 0 0 0 10px var(--accent-light);
  animation: pur-ok-pop 0.4s cubic-bezier(0.2, 0.9, 0.3, 1.25) both;
}
.pur-ok-badge svg {
  width: 38px;
  height: 38px;
}
.pur-ok-badge path {
  stroke-dasharray: 1;
  animation: pur-ok-draw 0.35s 0.25s ease-out both;
}
.pur-ok-title {
  margin: 0 0 6px;
  font-size: 1.4rem;
  font-weight: 700;
  color: var(--text);
}
.pur-ok-desc {
  margin: 0;
  font-size: var(--fs-sm, 0.82rem);
  line-height: 1.6;
  color: var(--text-secondary);
}
.pur-ok-receipt {
  width: 100%;
  margin: 24px 0 0;
  padding: 6px 18px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius, 10px);
  background: var(--surface-alt, var(--accent-light));
  font-size: var(--fs-sm, 0.82rem);
}
.pur-ok-receipt > div {
  display: flex;
  justify-content: space-between;
  gap: 16px;
  padding: 11px 0;
}
.pur-ok-receipt > div + div {
  border-top: 1px solid var(--border-light);
}
.pur-ok-receipt dt {
  color: var(--text-secondary);
}
.pur-ok-receipt dd {
  margin: 0;
  font-weight: 600;
  color: var(--text);
}
.pur-ok-receipt .is-key dd {
  color: var(--accent);
}
.pur-ok-btn {
  width: 100%;
  min-height: 44px;
  margin-top: 24px;
  border: none;
  border-radius: var(--radius-sm, 6px);
  background: var(--accent);
  color: var(--text-on-accent, #ffffff);
  font: inherit;
  font-weight: 600;
  font-size: var(--fs-sm, 0.82rem);
  cursor: pointer;
}
.pur-ok-btn:hover {
  filter: brightness(1.08);
}
@keyframes pur-ok-pop {
  from { transform: scale(0.5); opacity: 0; }
}
@keyframes pur-ok-draw {
  from { stroke-dashoffset: 1; }
  to { stroke-dashoffset: 0; }
}
@media (max-width: 640px) {
  .pur-ok {
    padding: 36px 20px calc(24px + env(safe-area-inset-bottom, 0px));
  }
}
@media (prefers-reduced-motion: reduce) {
  .pur-ok-badge,
  .pur-ok-badge path {
    animation: none;
  }
}
</style>
