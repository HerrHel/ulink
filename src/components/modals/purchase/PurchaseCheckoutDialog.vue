<template>
  <div class="pur-checkout-overlay" @mousedown.self="emit('back')">
    <div class="pur-checkout-dialog" @mousedown.stop>
      <!-- 左侧：选择支付方式与扫码区域 -->
      <div class="pur-checkout-left">
        <div class="pur-checkout-head">
          <h4 class="pur-co-title">{{ t('purchase.checkoutTitle') }}</h4>
          <p class="pur-co-subtitle">{{ t(phone ? 'purchase.checkoutSubtitlePhone' : 'purchase.checkoutSubtitle') }}</p>
        </div>

        <!-- 支付方式切换 Tab（微信支付 / 支付宝） -->
        <div class="pur-channels-tabs" role="tablist">
          <button
            v-for="c in PAY_CHANNELS"
            :key="c.id"
            type="button"
            class="pur-channel-tab"
            :class="{ active: channel === c.id }"
            :data-testid="`channel-${c.id}`"
            @click="emit('change-channel', c.id)"
          >
            <svg
              viewBox="0 0 24 24"
              aria-hidden="true"
              class="pur-tab-icon"
              :style="{ color: PAY_BRANDS[c.id].color }"
            >
              <path :d="PAY_BRANDS[c.id].path" />
            </svg>
            {{ t(c.labelKey) }}
          </button>
        </div>

        <!-- 二维码扫码区 -->
        <div class="pur-qr-box">
          <!-- 当前扫码渠道标识（让用户一眼分清微信 / 支付宝二维码） -->
          <div
            v-if="qrDataUrl && !creating"
            class="pur-qr-brand"
            :data-testid="`qr-brand-${channel}`"
          >
            <span class="pur-qr-brand-icon" :style="{ color: PAY_BRANDS[channel].color }">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path :d="PAY_BRANDS[channel].path" />
              </svg>
            </span>
            <span class="pur-qr-brand-name">{{ t(`purchase.channel.${channel}`) }}</span>
          </div>
          <!-- 微信里打开：支付宝通常被拦，引导到系统浏览器 -->
          <div v-if="phoneAlipay && inWechat" class="pur-phone-pay" data-testid="wechat-browser-tip">
            <p class="pur-phone-title">{{ t('purchase.phone.browserTitle') }}</p>
            <p class="pur-phone-tip">{{ t('purchase.phone.browserTip') }}</p>
          </div>

          <!-- 手机浏览器：直接去支付宝付，不让人扫自己屏幕上的码 -->
          <div v-else-if="phoneAlipay" class="pur-phone-pay">
            <a
              v-if="!expired"
              :href="alipayUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="pur-phone-btn"
              data-testid="alipay-open"
            >{{ t('purchase.phone.alipayOpen') }}</a>
            <p v-if="!expired" class="pur-phone-tip">{{ t('purchase.phone.alipayTip') }}</p>
            <p class="pur-countdown-tip">
              {{ expired ? t('purchase.phone.expired') : t('purchase.phone.countdown', { time: countdown }) }}
            </p>
          </div>

          <div v-else class="pur-qr-frame">
            <!-- 支付宝电脑端：官方嵌入式付款码（扫一次直接付款） -->
            <iframe
              v-if="embedUrl && qrDataUrl && !creating"
              :src="embedUrl"
              :title="t('purchase.qrAlt')"
              class="pur-qr-embed"
              data-testid="alipay-embed"
              sandbox="allow-scripts allow-same-origin allow-forms"
              scrolling="no"
              @load="embedLoaded = true"
            ></iframe>

            <!-- 成功加载二维码 -->
            <img v-else-if="qrDataUrl && !creating" :src="qrDataUrl" :alt="t('purchase.qrAlt')" />

            <!-- 正在创建订单/生成二维码 -->
            <div v-else-if="creating" class="pur-qr-state pur-qr-loading-state">
              <div class="pur-spinner" aria-hidden="true"></div>
              <p class="pur-qr-state-text">{{ t('purchase.creating') }}</p>
            </div>

            <!-- 渠道未开通 -->
            <div v-else-if="error === 'channel_not_configured'" class="pur-qr-state pur-qr-warn-state">
              <div class="pur-state-icon pur-state-warn">!</div>
              <p class="pur-state-title">{{ channel === 'wechat' ? (isZh ? '微信支付暂未开通' : 'WeChat Pay Unavailable') : (isZh ? '支付宝暂未开通' : 'Alipay Unavailable') }}</p>
              <p class="pur-state-desc">{{ isZh ? ('请尝试切换为' + (channel === 'wechat' ? '支付宝' : '微信支付')) : ('Please switch to ' + (channel === 'wechat' ? 'Alipay' : 'WeChat Pay')) }}</p>
              <button
                type="button"
                class="pur-btn-retry"
                @click="emit('change-channel', otherChannel)"
              >
                {{ isZh ? ('切换为' + (channel === 'wechat' ? '支付宝' : '微信支付')) : ('Switch to ' + (channel === 'wechat' ? 'Alipay' : 'WeChat Pay')) }}
              </button>
            </div>

            <!-- 未登录 -->
            <div v-else-if="error === 'unauthorized'" class="pur-qr-state pur-qr-error-state">
              <div class="pur-state-icon">🔒</div>
              <p class="pur-state-title">{{ isZh ? '请先登录账号' : 'Please Sign In' }}</p>
              <p class="pur-state-desc">{{ isZh ? '登录后即可开通并绑定会员特权' : 'Sign in to activate and bind member privileges' }}</p>
              <button type="button" class="pur-btn-retry" @click="emit('login')">
                {{ isZh ? '立即登录' : 'Sign In Now' }}
              </button>
            </div>

            <!-- 其他错误（网络/服务暂时不可用） -->
            <div v-else-if="error" class="pur-qr-state pur-qr-error-state">
              <div class="pur-state-icon">✕</div>
              <p class="pur-state-title">{{ t(`purchase.error.${error}`) }}</p>
              <p v-if="error === 'network'" class="pur-state-desc pur-network-hint">
                {{ t('purchase.networkHint') }}
              </p>
              <div class="pur-state-actions">
                <button type="button" class="pur-btn-retry" @click="emit('retry')">
                  {{ t('common.retry') || (isZh ? '点击重试' : 'Retry') }}
                </button>
              </div>
            </div>

            <!-- 兜底加载态 -->
            <div v-else class="pur-qr-state pur-qr-loading-state">
              <div class="pur-spinner" aria-hidden="true"></div>
              <p class="pur-qr-state-text">{{ t('common.loading') }}</p>
            </div>

            <!-- 支付宝付款码页面加载较慢：盖一层加载提示 -->
            <div v-if="embedUrl && qrDataUrl && !creating && !embedLoaded" class="pur-qr-state pur-embed-loading" data-testid="alipay-embed-loading">
              <div class="pur-spinner" aria-hidden="true"></div>
              <p class="pur-qr-state-text">{{ t('common.loading') }}</p>
            </div>
          </div>

          <template v-if="qrDataUrl && !creating && !phoneAlipay">
            <p v-if="phone && channel === 'wechat'" class="pur-phone-tip" data-testid="wechat-phone-tip">{{ t('purchase.phone.wechatTip') }}</p>
            <p v-else class="pur-scan-tip">{{ t(`purchase.scan.${channel}`) }}</p>
            <p v-if="embedUrl && !expired" class="pur-countdown-tip">{{ t('purchase.alipaySlowHint') }}</p>
            <p class="pur-countdown-tip">
              {{ expired ? t('purchase.expired') : t('purchase.countdown', { time: countdown }) }}
            </p>
            <a
              v-if="order?.payUrl && channel === 'alipay' && !expired"
              :href="order.payUrl"
              target="_blank"
              rel="noopener noreferrer"
              class="pur-direct-pay-link"
            >
              {{ isZh ? '跳转支付宝网页支付' : 'Open Alipay Web Pay' }} &rarr;
            </a>
          </template>
        </div>

        <!-- 订单明细小结 -->
        <div class="pur-order-summary">
          <div class="pur-summary-row">
            <span class="pur-summary-label">{{ t('purchase.todayPay') }}</span>
            <b class="pur-summary-price">{{ yen(order?.amountCents || plan.priceCents || 0) }}</b>
          </div>
          <div class="pur-summary-row sub">
            <span class="pur-summary-label">{{ t('purchase.billingCycle') }}</span>
            <span class="pur-summary-val">1 {{ plan.periodLabel }}</span>
          </div>
        </div>

        <!-- 操作按钮 -->
        <div class="pur-checkout-actions">
          <button type="button" class="pur-btn-ghost" @click="emit('back')">
            {{ t('purchase.backToPlans') }}
          </button>
          <button v-if="expired" type="button" class="pur-btn-ghost" @click="emit('restart')">
            {{ t('purchase.recreate') }}
          </button>
        </div>
      </div>

      <!-- 右侧：升级套餐详情与特权清单（Supabase 样式） -->
      <div class="pur-checkout-right">
        <button
          class="pur-co-close"
          :aria-label="t('common.close')"
          @click="emit('back')"
          v-html="I.close"
        ></button>

        <div class="pur-plan-intro">
          <h4 class="pur-intro-title">
            {{ isUserPro ? t('purchase.renewFor', { name: plan.chineseName || plan.name }) : t('purchase.upgradeTo', { name: plan.chineseName || plan.name }) }}
          </h4>
          <p class="pur-intro-desc">
            {{ plan.desc }}
          </p>
        </div>

        <div class="pur-features-box">
          <div class="pur-features-title">{{ t('purchase.featuresIncluded') }}</div>
          <div class="pur-features-checklist">
            <div v-for="(item, fi) in plan.bullets" :key="fi" class="pur-chk-item">
              <span class="pur-chk-icon">✓</span>
              <div class="pur-chk-content">
                <!-- 结算页只列名称和额度，说明已在上一页看过 -->
                <span class="pur-chk-text">{{ item.text }}</span>
                <span v-if="item.value" class="pur-chk-value">{{ item.value }}</span>
              </div>
            </div>
          </div>
        </div>

        <div class="pur-checkout-footnote">
          {{ plan.footerNote || (isZh ? '支付完成后权益立即生效，随订随用，到期不自动扣款。' : 'Privileges take effect immediately upon payment. No auto-renewal.') }}
        </div>
        <div class="pur-checkout-agreements">
          <span>{{ isZh ? '支付即代表已阅读并同意 ' : 'Payment indicates agreement with ' }}</span>
          <a href="/legal/terms-of-service.html" target="_blank" rel="noopener noreferrer">{{ isZh ? '《用户服务协议》' : 'Terms of Service' }}</a>
          <span>{{ isZh ? ' 与 ' : ' and ' }}</span>
          <a href="/legal/refund-policy.html" target="_blank" rel="noopener noreferrer">{{ isZh ? '《退款政策》' : 'Refund Policy' }}</a>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * 收银台结算弹层：左侧渠道切换 + 二维码 / 各错误态 + 订单小结，右侧套餐权益与协议。
 * 纯展示组件——下单、轮询、倒计时状态机都在父级的 usePurchaseCheckout 里，这里只回传意图。
 */
import { computed, ref, watch } from 'vue'
import { I } from '../../../config/icons.js'
import { t, useI18n } from '../../../i18n/index.js'
import type { PaymentChannel, PaymentOrder } from '../../../composables/domain/usePayment.js'
import { PAY_BRANDS, PAY_CHANNELS } from '../../../config/payBrands.js'
import { isAlipayEmbedUrl } from '../../../contracts/pay.js'
import { yen, type TierCardView } from '../../../lib/purchasePlans.js'
import { isPhoneBrowser, isWeChatBrowser } from '../../../lib/payDevice.js'

const props = defineProps<{
  plan: TierCardView
  channel: PaymentChannel
  qrDataUrl: string
  creating: boolean
  error: string | null
  order: PaymentOrder | null
  countdown: string
  expired: boolean
  isUserPro: boolean
}>()
const emit = defineEmits<{
  (e: 'back'): void
  (e: 'restart'): void
  (e: 'retry'): void
  (e: 'login'): void
  (e: 'change-channel', channel: PaymentChannel): void
}>()

const { locale } = useI18n()
const isZh = computed(() => locale.value.startsWith('zh'))
const embedUrl = computed(() => (props.channel === 'alipay' && isAlipayEmbedUrl(props.order?.qrCode) ? props.order.qrCode : ''))
const phone = isPhoneBrowser()
const inWechat = isWeChatBrowser()
/** 支付宝收银台链接；轮询查单返回的订单可能不带 payUrl，手机订单的 qrCode 就是同一个链接 */
const alipayUrl = computed(() => {
  const o = props.order
  if (!o || props.channel !== 'alipay') return ''
  return o.payUrl || (o.qrCode?.startsWith('https://openapi.alipay.com/') ? o.qrCode : '')
})
/** 手机上支付宝订单已就绪：用按钮代替二维码 */
const phoneAlipay = computed(() => phone && !!alipayUrl.value && !!props.qrDataUrl && !props.creating)
/** 付款码页面由支付宝加载，常要好几秒；换订单时重新显示加载中 */
const embedLoaded = ref(false)
watch(embedUrl, () => { embedLoaded.value = false })
const otherChannel = computed<PaymentChannel>(() => (props.channel === 'wechat' ? 'alipay' : 'wechat'))
</script>

<style scoped>
/* ── Supabase 风格独立 2-Column 结算支付弹层 ── */
.pur-checkout-overlay {
  position: absolute;
  inset: 0;
  background: var(--overlay, rgba(0, 0, 0, 0.65));
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 50;
  padding: 20px;
}

.pur-checkout-dialog {
  display: grid;
  grid-template-columns: 1.15fr 1fr;
  width: min(860px, calc(100vw - 40px));
  max-height: min(90vh, 680px);
  max-height: min(90dvh, 680px);
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg, 14px);
  box-shadow: 0 20px 48px -12px rgba(0, 0, 0, 0.28), 0 0 0 1px rgba(0, 0, 0, 0.05);
  overflow: hidden;
  animation: purScaleIn 0.2s var(--ease-out);
}

@keyframes purScaleIn {
  from {
    transform: scale(0.96);
    opacity: 0;
  }
  to {
    transform: scale(1);
    opacity: 1;
  }
}

/* 左侧：支付方式与扫码区域 */
.pur-checkout-left {
  padding: 28px 24px 28px 28px;
  border-right: 1px solid var(--border-light);
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}

.pur-co-title {
  margin: 0;
  font-size: var(--fs-md, 0.95rem);
  font-weight: 700;
  color: var(--text);
}
.pur-co-subtitle {
  margin: 4px 0 16px;
  font-size: var(--fs-xs, 0.75rem);
  color: var(--text-secondary);
}

/* 支付渠道切换标签（iOS / Linear 风格连体胶囊，消除碎杂色块） */
.pur-channels-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 2px;
  padding: 3px;
  margin-bottom: 16px;
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm, 8px);
}
.pur-channel-tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 7px 12px;
  border-radius: calc(var(--radius-sm, 8px) - 2px);
  font: inherit;
  font-size: var(--fs-xs, 0.75rem);
  font-weight: 500;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease, box-shadow 0.15s ease;
}
.pur-channel-tab:hover {
  color: var(--text);
}
.pur-channel-tab.active {
  background: var(--surface);
  color: var(--accent);
  font-weight: 600;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.08);
}
.pur-tab-icon {
  width: 16px;
  height: 16px;
  flex: none;
  fill: currentColor;
  transition: opacity 0.15s ease;
}
.pur-channel-tab:not(.active) .pur-tab-icon {
  opacity: 0.55;
}

/* 当前扫码渠道标识 */
.pur-qr-brand {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 10px;
  padding: 4px 10px 4px 6px;
  border-radius: 999px;
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
  font-size: var(--fs-xs, 0.75rem);
  font-weight: 600;
  color: var(--text);
  line-height: 1;
}
.pur-qr-brand-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.pur-qr-brand-icon svg {
  width: 18px;
  height: 18px;
  fill: currentColor;
}
.pur-qr-brand-name {
  white-space: nowrap;
}

/* 二维码容器 */
.pur-qr-box {
  display: flex;
  flex-direction: column;
  align-items: center;
  text-align: center;
  margin: 4px 0 16px;
}
.pur-qr-frame {
  position: relative;
  width: 190px;
  height: 190px;
  padding: 8px;
  border-radius: var(--radius-sm, 8px);
  background: #ffffff;
  border: 1px solid var(--border-light);
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
}
.pur-embed-loading {
  position: absolute;
  inset: 0;
  pointer-events: none;
}
.pur-qr-embed {
  width: 172px;
  height: 172px;
  border: 0;
  flex: none;
}
.pur-qr-frame img {
  width: 100%;
  height: 100%;
  object-fit: contain;
}
.pur-qr-loading {
  font-size: var(--fs-xs, 0.75rem);
  color: var(--text-muted);
}
.pur-qr-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 10px;
  text-align: center;
  height: 100%;
  width: 100%;
}
.pur-qr-state .pur-spinner {
  width: 24px;
  height: 24px;
  border: 2px solid var(--border);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: pur-spin 0.8s linear infinite;
  margin-bottom: 8px;
}
@keyframes pur-spin {
  to { transform: rotate(360deg); }
}
.pur-qr-state-text {
  margin: 0;
  font-size: var(--fs-xs, 0.75rem);
  color: var(--text-muted);
}
.pur-state-icon {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  display: flex;
  align-items: center;
  justify-content: center;
  font-weight: 700;
  font-size: 13px;
  margin-bottom: 6px;
  background: var(--surface-hover);
  color: var(--text-muted);
  border: 1px solid var(--border-light);
}
.pur-state-icon.pur-state-warn {
  background: var(--accent-light);
  color: var(--accent);
  border-color: var(--accent);
}
.pur-state-title {
  margin: 0 0 4px;
  font-size: var(--fs-xs, 0.75rem);
  font-weight: 600;
  color: var(--text);
  line-height: 1.4;
}
.pur-state-desc {
  margin: 0 0 8px;
  font-size: var(--fs-2xs, 0.7rem);
  color: var(--text-muted);
  line-height: 1.3;
}
.pur-btn-retry {
  padding: 5px 12px;
  font-size: var(--fs-2xs, 0.72rem);
  border-radius: var(--radius-sm, 6px);
  background: var(--accent);
  color: #fff;
  border: none;
  cursor: pointer;
  font-weight: 500;
  transition: opacity 0.15s ease;
}
.pur-btn-retry:hover {
  opacity: 0.9;
}
.pur-network-hint {
  font-size: 11px !important;
  line-height: 1.35 !important;
  color: var(--text-muted) !important;
  max-width: 175px !important;
  margin: 0 0 10px !important;
}
.pur-state-actions {
  display: flex;
  gap: 8px;
  align-items: center;
  justify-content: center;
}
.pur-scan-tip {
  margin: 10px 0 4px;
  font-size: var(--fs-xs, 0.75rem);
  font-weight: 600;
  color: var(--text);
}
.pur-countdown-tip {
  margin: 0;
  font-size: var(--fs-2xs, 0.72rem);
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.pur-direct-pay-link {
  display: inline-block;
  margin-top: 6px;
  font-size: var(--fs-2xs, 0.72rem);
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 3px;
  transition: opacity var(--transition-fast);
}
.pur-direct-pay-link:hover {
  opacity: 0.8;
}

/* 手机付款：大按钮代替二维码 */
.pur-phone-pay {
  width: 100%;
  padding: 8px 0 4px;
}
.pur-phone-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  min-height: 48px;
  border-radius: var(--radius-sm, 8px);
  background: #1677ff;
  color: #ffffff;
  font-size: 1rem;
  font-weight: 600;
  text-decoration: none;
}
.pur-phone-btn:active {
  opacity: 0.85;
}
.pur-phone-title {
  margin: 0;
  font-size: var(--fs-md, 0.95rem);
  font-weight: 600;
  color: var(--text);
}
.pur-phone-tip {
  margin: 10px 0 6px;
  font-size: var(--fs-sm, 0.82rem);
  line-height: 1.6;
  color: var(--text-secondary);
}

/* 订单明细小卡（轻盈通透，杜绝大黄块） */
.pur-order-summary {
  margin-top: auto;
  padding: 12px 14px;
  border-radius: var(--radius-sm, 8px);
  background: var(--surface-hover);
  border: 1px solid var(--border-light);
  display: flex;
  flex-direction: column;
  gap: 6px;
}
.pur-summary-row {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
}
.pur-summary-label {
  font-size: var(--fs-xs, 0.75rem);
  color: var(--text-secondary);
}
.pur-summary-price {
  font-size: var(--fs-lg, 1.1rem);
  font-weight: 700;
  color: var(--accent);
}
.pur-summary-row.sub {
  font-size: var(--fs-2xs, 0.72rem);
  color: var(--text-muted);
}
.pur-summary-val {
  font-weight: 500;
}

.pur-checkout-actions {
  display: flex;
  gap: 8px;
  margin-top: 14px;
}
.pur-btn-ghost {
  flex: 1;
  min-height: 36px;
  border: 1px solid var(--border-light);
  border-radius: var(--radius-sm, 8px);
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: var(--fs-xs, 0.75rem);
  font-weight: 500;
  cursor: pointer;
  transition: var(--transition-fast);
}
.pur-btn-ghost:hover {
  background: var(--surface-hover);
  color: var(--text);
  border-color: var(--border);
}

/* 右侧：升级详情与特权清单（Supabase 纯净一体化，底色与左侧完全同色） */
.pur-checkout-right {
  position: relative;
  padding: 28px 28px 28px 24px;
  background: var(--surface);
  display: flex;
  flex-direction: column;
  overflow-y: auto;
}

.pur-co-close {
  position: absolute;
  top: 18px;
  right: 18px;
  width: 28px;
  height: 28px;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  border-radius: var(--radius-sm, 6px);
  background: transparent;
  color: var(--text-muted);
  font-size: 1.25rem;
  line-height: 1;
  cursor: pointer;
  transition: var(--transition-fast);
}
.pur-co-close :deep(svg) {
  width: 16px;
  height: 16px;
}
.pur-co-close:hover {
  background: var(--surface-hover);
  color: var(--text);
}

.pur-plan-intro {
  margin-bottom: 20px;
  padding-right: 28px;
}
.pur-intro-title {
  margin: 0;
  font-size: var(--fs-md, 0.95rem);
  font-weight: 700;
  color: var(--text);
}
.pur-intro-desc {
  margin: 6px 0 0;
  font-size: var(--fs-xs, 0.75rem);
  color: var(--text-secondary);
  line-height: 1.45;
}

.pur-features-box {
  flex: 1;
  margin-bottom: 16px;
}
.pur-features-title {
  font-size: var(--fs-xs, 0.75rem);
  font-weight: 600;
  color: var(--text-secondary);
  margin-bottom: 12px;
}
.pur-features-checklist {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.pur-chk-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}
.pur-chk-icon {
  font-size: 13px;
  font-weight: 700;
  color: var(--accent);
  flex-shrink: 0;
  line-height: 1.35;
}
.pur-chk-content {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 10px;
}
.pur-chk-text {
  font-size: var(--fs-xs, 0.75rem);
  line-height: 1.4;
  color: var(--text);
}
.pur-chk-value {
  flex-shrink: 0;
  font-size: var(--fs-xs, 0.75rem);
  font-weight: 600;
  color: var(--text);
  font-variant-numeric: tabular-nums;
}

.pur-checkout-footnote {
  margin-top: auto;
  padding-top: 12px;
  border-top: 1px solid var(--border);
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.4;
}
.pur-checkout-agreements {
  margin-top: 6px;
  font-size: 11px;
  color: var(--text-muted);
  line-height: 1.4;
}
.pur-checkout-agreements a {
  color: var(--accent);
  text-decoration: underline;
  text-underline-offset: 2px;
}
.pur-checkout-agreements a:hover {
  filter: brightness(1.15);
}


@media (max-width: 720px) {
  .pur-checkout-dialog {
    grid-template-columns: 1fr;
    max-height: 92vh;
    max-height: 92dvh;
  }
  .pur-checkout-left {
    border-right: none;
    border-bottom: 1px solid var(--border-light);
    padding: 20px;
  }
  .pur-checkout-right {
    padding: 20px;
  }
}
</style>
