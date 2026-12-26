<template>
  <div
    v-if="visible"
    class="modal-mask pur-mask"
    :class="{ open: visible }"
    role="dialog"
    aria-modal="true"
    :aria-label="isUserPro ? t('purchase.renewTitle') : t('purchase.title')"
    @mousedown="onMaskMouseDown"
    @click="onMaskClick"
  >
    <div class="modal pur-modal" @mousedown.stop @click.stop>
      <!-- 顶部标题与周期切换（极简克制风格） -->
      <div class="pur-head">
        <div class="pur-head-main">
          <h3 class="pur-title">{{ isUserPro ? t('purchase.renewTitle') : t('purchase.title') }}</h3>
          <p class="pur-subtitle">{{ t('purchase.subtitle') }}</p>
          <!-- 已是 PRO：说明提前续费会从到期日起顺延（settle_paid_order 叠加有效期），剩余天数不浪费 -->
          <p v-if="renewDaysLeft !== null" class="pur-renew-note" data-testid="purchase-renew-note">
            {{ t('purchase.renewCarryOver', { n: renewDaysLeft }) }}
          </p>
        </div>

        <div class="pur-head-actions">
          <!-- 周期切换胶囊（仅保留包月、包季、包年） -->
          <div class="pur-cycle-tabs" role="tablist">
            <button
              type="button"
              class="pur-cycle-tab"
              :class="{ active: selectedCycle === 'monthly' }"
              @click="onSelectCycleTab('monthly')"
            >
              {{ t('purchase.cycleMonthly') }}
            </button>
            <button
              type="button"
              class="pur-cycle-tab"
              :class="{ active: selectedCycle === 'quarterly' }"
              @click="onSelectCycleTab('quarterly')"
            >
              {{ t('purchase.cycleQuarterly') }}
            </button>
            <button
              type="button"
              class="pur-cycle-tab pur-cycle-tab-recommended"
              :class="{ active: selectedCycle === 'yearly' }"
              @click="onSelectCycleTab('yearly')"
            >
              {{ t('purchase.cycleYearly') }}
            </button>
          </div>

          <button
            class="pur-close"
            :aria-label="t('common.close')"
            @click="close"
          >
            &times;
          </button>
        </div>
      </div>

      <!-- ① 套餐卡片主视图（Supabase 极简克制 3/4 列卡片，底部无支付条） -->
      <div class="pur-body">
        <div v-if="loadingPlans" class="pur-hint">{{ t('common.loading') }}</div>

        <template v-else>
          <div v-if="displayCards.length === 0" class="pur-empty">
            {{ t('purchase.noPlans') }}
          </div>

          <template v-else>
            <!-- 上次没付完的订单：可接着付，不用重新下单 -->
            <div v-if="pendingOrder && stage === 'select'" class="pur-pending" data-testid="purchase-pending">
              <span>{{ t('purchase.pending.banner', { plan: planLabel(pendingOrder.planId), price: yen(pendingOrder.amountCents) }) }}</span>
              <button type="button" class="pur-pending-btn" data-testid="purchase-resume" @click="resumePending">
                {{ t('purchase.pending.resume') }}
              </button>
            </div>

            <!-- 卡片网格（对齐 Supabase 格局，适配站点配色） -->
            <div class="pur-cards-grid">
              <PurchaseTierCard
                v-for="p in filteredCards"
                :key="p.planId"
                :card="p"
                :selected="selectedPlan === p.planId"
                :is-user-pro="isUserPro"
                :is-current-free="isCurrentFree"
                @select="onCardClick"
                @subscribe="onCardSubscribe"
              />
            </div>

            <p v-if="error === 'channel_not_configured'" class="pur-note pur-note-warn">
              {{ t('purchase.notOpen') }}
            </p>
            <p v-else-if="error" class="pur-note pur-note-error">{{ t(`purchase.error.${error}`) }}</p>

            <!-- 底部折叠区：查看完整参数对比表 -->
            <PurchaseCompareTable :plans="plans" :current-plan-id="currentPlanId" />
          </template>
        </template>
      </div>

      <!-- ② 点击升级/续费后唤起的 Supabase 风格独立 2-Column 结算支付弹层（图2同款） -->
      <Transition name="pur-fade">
        <PurchaseCheckoutDialog
          v-if="stage === 'paying' && activePlan"
          :plan="activePlan"
          :channel="selectedChannel"
          :qr-data-url="qrDataUrl"
          :creating="creating"
          :error="error"
          :order="order"
          :countdown="countdown"
          :expired="expired"
          :is-user-pro="isUserPro"
          @back="backToSelect"
          @restart="restart"
          @retry="submit"
          @login="authStore.authModalOpen = true"
          @change-channel="onChangeChannelWhilePaying"
        />
      </Transition>

      <!-- ③ 支付成功 -->
      <div v-if="stage === 'done'" class="pur-body pur-done">
        <div class="pur-done-icon" aria-hidden="true">✓</div>
        <h4>{{ t('purchase.successTitle') }}</h4>
        <p>{{ t('purchase.successDesc') }}</p>
        <button type="button" class="pur-primary" data-testid="purchase-done" @click="close">
          {{ t('common.close') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 会员收银台外壳：周期切换 + 套餐卡片网格 + 对比表 + 结算弹层 + 成功页。
 * - 卡片数据推导（价格 / 立省 / 权益清单）→ lib/purchasePlans.ts（纯函数，可单测）
 * - 下单竞态 / 倒计时 / 轮询终态状态机 → composables/domain/usePurchaseCheckout.ts
 * - 子视图 → ./purchase/（PurchaseTierCard / PurchaseCompareTable / PurchaseCheckoutDialog）
 */
import { computed, ref, watch } from 'vue'
import QRCode from 'qrcode'
import { usePayment, type PaymentChannel, type PaymentOrder } from '../../composables/domain/usePayment.js'
import { forgetPendingOrder, lookupPendingOrder, rememberPendingOrder } from '../../composables/domain/pendingOrder.js'
import { usePurchaseCheckout } from '../../composables/domain/usePurchaseCheckout.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'
import { t, useI18n } from '../../i18n/index.js'
import { fetchPurchasePlans, getCachedPlans, type PlanRow } from '../../composables/domain/usePurchasePlans.js'
import { useAuthStore } from '../../stores/auth.js'
import { useEntitlement } from '../../composables/domain/useEntitlement.js'
import { toast } from '../../lib/toast.js'
import { useUIStore } from '../../stores/ui.js'
import { daysUntilExpiry } from '../../lib/renewal.js'
import {
  buildDisplayCards,
  cardMatchesCycle,
  detectTestTierEnv,
  filterCardsByCycle,
  pickPlanSelection,
  planLabel,
  yen,
  type PurchaseCycle,
  type TierCardView,
} from '../../lib/purchasePlans.js'
import { trackFunnel } from '../../lib/funnel.js'
import PurchaseTierCard from './purchase/PurchaseTierCard.vue'
import PurchaseCompareTable from './purchase/PurchaseCompareTable.vue'
import PurchaseCheckoutDialog from './purchase/PurchaseCheckoutDialog.vue'

const props = defineProps<{ visible: boolean; currentPlanId?: string }>()
const emit = defineEmits<{ (e: 'close'): void; (e: 'paid'): void }>()
const authStore = useAuthStore()
const entService = useEntitlement()
const ui = useUIStore()
const { locale } = useI18n()
const isZh = computed(() => locale.value.startsWith('zh'))

const { onMaskMouseDown, onMaskClick } = useMaskClose(() => close())

const effectivePlanId = computed(() => {
  if (props.currentPlanId && props.currentPlanId !== 'free') return props.currentPlanId
  if (entService.isPaid.value && entService.planId.value) return entService.planId.value
  return props.currentPlanId || 'free'
})
const isUserPro = computed(() =>
  entService.isPaid.value || (effectivePlanId.value !== '' && effectivePlanId.value !== 'free'),
)
const isCurrentFree = computed(() => !isUserPro.value)

/** 当前 PRO 剩余天数（未付费 / 无到期日 / 已过期为 null），用于「续费顺延」说明 */
const renewDaysLeft = computed(() =>
  entService.isPaid.value ? daysUntilExpiry(entService.expiresAt.value) : null,
)

const pay = usePayment()
const initialPlans = getCachedPlans()
const plans = ref<PlanRow[]>(initialPlans)
const loadingPlans = ref(initialPlans.length === 0)
const selectedPlan = ref('')
const selectedCycle = ref<PurchaseCycle>('yearly')

function applyPlanSelection(list: PlanRow[]) {
  const pick = pickPlanSelection(list, {
    effectivePlanId: effectivePlanId.value,
    preferCycle: ui.purchasePreferCycle,
    currentCycle: selectedCycle.value,
  })
  if (!pick) return
  selectedCycle.value = pick.cycle
  selectedPlan.value = pick.planId
}
applyPlanSelection(plans.value)

/** 上次没付完、现在还能付的订单 */
const pendingOrder = ref<PaymentOrder | null>(null)

// 结算状态机（下单竞态 / 倒计时过期 / 轮询终态）统一收在 usePurchaseCheckout
const checkout = usePurchaseCheckout({
  pay,
  getPlanId: () => selectedPlan.value,
  renderQr: (text) => QRCode.toDataURL(text, { width: 480, margin: 1 }),
  onCreateFailed: (err) => {
    if (err === 'channel_not_configured') {
      toast(t('purchase.notOpen') || '该支付方式暂未开通', false)
    } else if (err === 'unauthorized') {
      toast(t('purchase.error.unauthorized') || '请先登录后再购买', false)
      authStore.authModalOpen = true
    } else {
      toast(t(`purchase.error.${err}`) || '订单创建失败，请重试', false)
    }
  },
  onCreated: (o) => {
    pendingOrder.value = null
    rememberPendingOrder(o)
  },
  onDead: () => {
    pendingOrder.value = null
    forgetPendingOrder()
  },
  onPaid: () => {
    forgetPendingOrder()
    void entService.refresh().catch(() => {})
    emit('paid')
  },
})
const { stage, selectedChannel, qrDataUrl, countdown, expired } = checkout
const submit = checkout.submit
const restart = checkout.restart
const backToSelect = checkout.backToSelect
const onChangeChannelWhilePaying = (channel: PaymentChannel) => checkout.changeChannel(channel)

const order = computed(() => pay.order.value)
const error = computed(() => pay.error.value)
const creating = computed(() => pay.creating.value)

/** 整理出所有的卡片数据（纯中文套餐名 + 划线原价 + 站点配色） */
const displayCards = computed<TierCardView[]>(() =>
  buildDisplayCards(plans.value, {
    effectivePlanId: effectivePlanId.value,
    currentPlanId: props.currentPlanId,
    isCurrentFree: isCurrentFree.value,
    isZh: isZh.value,
    showTestTiers: detectTestTierEnv(),
  }),
)

/** 顶部周期筛选过滤后的卡片 */
const filteredCards = computed(() => filterCardsByCycle(displayCards.value, selectedCycle.value))

/** 当前正在结算的套餐 */
const activePlan = computed(() =>
  displayCards.value.find((c) => c.planId === selectedPlan.value) || displayCards.value.find((c) => !c.isFree),
)

function onSelectCycleTab(cycle: PurchaseCycle) {
  selectedCycle.value = cycle
  const match = displayCards.value.find((c) => cardMatchesCycle(c, cycle))
  if (match) selectedPlan.value = match.planId
}

function onCardClick(card: TierCardView) {
  if (!card.isFree) selectedPlan.value = card.planId
}

async function onCardSubscribe(card: TierCardView) {
  if (card.isFree) return
  selectedPlan.value = card.planId
  await checkout.subscribe()
}

/** 打开收银台时找回未完成订单；用户已经开始新下单时不打断 */
async function loadPendingOrder() {
  pendingOrder.value = null
  const found = await lookupPendingOrder()
  if (!found || !props.visible || stage.value !== 'select') return
  if (found.state === 'payable') {
    pendingOrder.value = found.order
    return
  }
  stage.value = 'done'
  void entService.refresh().catch(() => {})
  emit('paid')
}

async function resumePending() {
  const o = pendingOrder.value
  if (!o) return
  if (new Date(o.expiresAt || 0).getTime() <= Date.now()) {
    pendingOrder.value = null
    toast(t('purchase.expired'), false)
    return
  }
  selectedPlan.value = o.planId
  await checkout.resume(o)
}

async function loadPlans() {
  if (plans.value.length === 0) loadingPlans.value = true
  try {
    const list = await fetchPurchasePlans()
    if (Array.isArray(list) && list.length > 0) {
      plans.value = list
      applyPlanSelection(list)
    }
  } finally {
    loadingPlans.value = false
  }
}

function close() {
  checkout.dispose()
  ui.purchasePreferCycle = null
  emit('close')
}

watch(
  () => props.visible,
  (v) => {
    if (v) {
      trackFunnel('purchase_open')
      checkout.open()
      void loadPlans()
      void loadPendingOrder()
      void entService.refresh()
    } else {
      checkout.dispose()
    }
  },
  // 组件由 App.vue 的 v-if 在打开瞬间创建，visible 在 setup 时已是 true，
  // 非 immediate 的 watch 永远不会触发 → 冷缓存时永久停在「加载中」。
  { immediate: true },
)

watch(effectivePlanId, () => applyPlanSelection(plans.value))
</script>

<style scoped>
/* ── 遮罩层（使用设计令牌，适应多主题） ── */
.pur-mask {
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--overlay, rgba(0, 0, 0, 0.65)) !important;
  backdrop-filter: blur(8px) !important;
  z-index: var(--z-modal, 6000);
  padding: 24px;
}

/* ── 宽屏模态框（极简克制，覆盖全局 .modal 的 max-width: 500px） ── */
.modal.pur-modal,
.pur-modal {
  position: relative;
  width: min(940px, calc(100vw - 32px)) !important;
  max-width: min(940px, calc(100vw - 32px)) !important;
  min-width: min(940px, calc(100vw - 32px)) !important;
  max-height: min(92vh, 880px) !important;
  max-height: min(92dvh, 880px) !important;
  display: flex !important;
  flex-direction: column !important;
  overflow: hidden !important;
  background: var(--surface) !important;
  border: 1px solid var(--border) !important;
  border-radius: var(--radius-lg, 14px) !important;
  box-shadow: var(--shadow-xl) !important;
  color: var(--text) !important;
}

/* 顶部导航区 */
.pur-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 20px 28px 16px;
  border-bottom: 1px solid var(--border-light);
  flex-shrink: 0;
}
.pur-head-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
}
.pur-title {
  margin: 0;
  font-size: var(--fs-lg, 1.1rem);
  font-weight: 700;
  color: var(--text);
  letter-spacing: -0.01em;
}
.pur-subtitle {
  margin: 0;
  font-size: var(--fs-xs, 0.75rem);
  color: var(--text-secondary);
}
.pur-pending {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
  padding: 10px 14px;
  border: 1px solid var(--accent);
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-alt);
  font-size: var(--fs-sm, 0.85rem);
}
.pur-pending-btn {
  flex-shrink: 0;
  padding: 6px 14px;
  border: none;
  border-radius: var(--radius-sm, 6px);
  background: var(--accent);
  color: var(--text-on-accent, #fff);
  font: inherit;
  cursor: pointer;
}
.pur-renew-note {
  margin: 6px 0 0;
  font-size: var(--fs-xs, 0.75rem);
  color: var(--accent);
}

.pur-head-actions {
  display: flex;
  align-items: center;
  gap: 14px;
}

/* 顶部周期切换胶囊（极简克制分段控制器） */
.pur-cycle-tabs {
  display: inline-flex;
  align-items: center;
  padding: 3px;
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-alt);
  border: 1px solid var(--border);
}
.pur-cycle-tab {
  padding: 5px 13px;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font: inherit;
  font-size: var(--fs-xs, 0.75rem);
  font-weight: 500;
  border-radius: var(--radius-xs, 4px);
  cursor: pointer;
  transition: var(--transition-fast);
  white-space: nowrap;
}
.pur-cycle-tab:hover {
  color: var(--text);
}
.pur-cycle-tab.active {
  background: var(--surface);
  color: var(--text);
  box-shadow: var(--shadow-xs);
  font-weight: 600;
}
.pur-cycle-tab-recommended.active {
  color: var(--accent);
}

.pur-close {
  width: 32px;
  height: 32px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm, 6px);
  background: var(--bg-alt);
  color: var(--text-secondary);
  font-size: 1.25rem;
  line-height: 1;
  cursor: pointer;
  transition: var(--transition-fast);
}
.pur-close:hover {
  background: var(--surface-hover);
  color: var(--text);
}

.pur-body {
  padding: 24px 28px 28px;
  overflow-y: auto;
  overflow-x: hidden;
  flex: 1;
}
.pur-hint,
.pur-empty {
  padding: 80px 0;
  text-align: center;
  font-size: var(--fs-base, 0.875rem);
  color: var(--text-muted);
}

/* ── 核心格局：极简克制横向并列卡片网格（双卡片居中展示） ── */
.pur-cards-grid {
  display: grid !important;
  grid-template-columns: repeat(2, minmax(0, 420px)) !important;
  justify-content: center !important;
  gap: 20px !important;
  align-items: stretch !important;
  width: 100% !important;
  margin: 0 auto !important;
}

.pur-note {
  margin: 12px 0 0;
  font-size: var(--fs-xs, 0.75rem);
  line-height: 1.5;
}
.pur-note-warn {
  color: var(--amber, #d97706);
}
.pur-note-error {
  color: var(--danger, #ef4444);
}

/* ── 支付成功 ── */
.pur-done {
  text-align: center;
  padding: 60px 20px;
}
.pur-done-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 56px;
  height: 56px;
  margin: 0 auto 16px;
  border-radius: 50%;
  background: var(--accent-light);
  color: var(--accent);
  font-size: 1.75rem;
  font-weight: 700;
}
.pur-done h4 {
  margin: 0 0 8px;
  font-size: var(--fs-lg, 1.1rem);
  font-weight: 700;
  color: var(--text);
}
.pur-done p {
  margin: 0 0 24px;
  font-size: var(--fs-sm, 0.82rem);
  color: var(--text-secondary);
}
.pur-primary {
  padding: 8px 32px;
  min-height: 38px;
  border: none;
  border-radius: var(--radius-sm, 6px);
  background: var(--accent);
  color: var(--text-on-accent, #ffffff);
  font: inherit;
  font-weight: 600;
  font-size: var(--fs-xs, 0.75rem);
  cursor: pointer;
}
.pur-primary:hover {
  background: var(--accent-hover, var(--accent-dark));
  filter: brightness(1.08);
}

/* ── 响应式适配 ── */
@media (max-width: 820px) {
  .pur-head {
    flex-wrap: wrap;
    gap: 12px;
  }
  .pur-cycle-tabs {
    order: 3;
    width: 100%;
    justify-content: center;
  }
}

@media (max-width: 720px) {
  .pur-cards-grid {
    grid-template-columns: 1fr !important;
    gap: 14px !important;
  }
}

@media (max-width: 640px) {
  .pur-mask {
    align-items: flex-end;
    padding: 0;
  }
  .modal.pur-modal,
  .pur-modal {
    width: 100% !important;
    max-width: 100% !important;
    min-width: 100% !important;
    max-height: 92vh !important;
    max-height: 92dvh !important;
    border-radius: var(--radius-lg, 14px) var(--radius-lg, 14px) 0 0 !important;
  }
  .pur-head {
    padding: 16px 20px 12px;
  }
  .pur-body {
    padding: 16px 20px calc(24px + env(safe-area-inset-bottom, 0px));
  }
  .pur-cards-grid {
    grid-template-columns: 1fr !important;
    gap: 14px;
  }
}

/* 弹层淡入动画 */
.pur-fade-enter-active,
.pur-fade-leave-active {
  transition: opacity 0.2s ease;
}
.pur-fade-enter-from,
.pur-fade-leave-to {
  opacity: 0;
}
</style>
