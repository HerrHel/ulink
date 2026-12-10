<template>
  <!-- 扩展 2.1「在网页上保存密码」：只在侧边栏模式、且扩展支持该功能时出现 -->
  <div v-if="visible" class="sp-card" data-testid="lv-ext-cred-card">
    <div class="sp-card-row">
      <div class="sp-row-meta">
        <div class="sp-row-title-with-badge">
          <span class="sp-row-title">{{ t('extPanel.credTitle') }}</span>
          <span class="sp-sync-status" data-testid="lv-ext-cred-status" :class="store.caps.granted ? 'ok' : 'error'">
            {{ store.caps.granted ? t('extPanel.credOn') : t('extPanel.credOff') }}
          </span>
        </div>
        <span class="sp-row-desc">{{ t('extPanel.credDesc') }}</span>
        <span v-if="!store.caps.granted && prereq === 'login'" class="sp-row-desc ext-cred-need">{{ t('extPanel.credNeedLoginHint') }}</span>
        <span v-else-if="!store.caps.granted && prereq === 'e2e'" class="sp-row-desc ext-cred-need">{{ t('extPanel.credNeedE2EHint') }}</span>
      </div>
      <div class="sp-row-ctrl">
        <button
          v-if="store.caps.granted"
          class="btn btn-secondary btn-sm"
          data-testid="lv-ext-cred-disable"
          @click.stop="onDisable"
        >
          {{ t('extPanel.credDisable') }}
        </button>
        <button
          v-else-if="!consentOpen"
          class="btn btn-primary btn-sm"
          data-testid="lv-ext-cred-enable"
          :disabled="prereq !== null"
          @click.stop="consentOpen = true"
        >
          {{ t('extPanel.credEnable') }}
        </button>
      </div>
    </div>

    <!-- 单独同意：条款写清读什么、何时读、去哪里；「同意并开启」由扩展借这次点击申请浏览器权限 -->
    <div v-if="consentOpen && !store.caps.granted" class="ext-consent" data-testid="lv-ext-consent">
      <div class="ext-consent-title">{{ t('extPanel.consentTitle') }}</div>
      <p>{{ t('extPanel.consentWill') }}</p>
      <ul>
        <li>{{ t('extPanel.consentItem1') }}</li>
        <li>{{ t('extPanel.consentItem2') }}</li>
        <li>{{ t('extPanel.consentItem3') }}</li>
      </ul>
      <p>{{ t('extPanel.consentWont') }}</p>
      <p>
        {{ t('extPanel.consentRevoke') }}
        <a href="/legal/privacy-policy.html" target="_blank" rel="noopener noreferrer">{{ t('extPanel.consentPolicy') }}</a>
      </p>
      <p v-if="store.consentPending" class="ext-consent-waiting" data-testid="lv-ext-consent-waiting">{{ t('extPanel.consentWaiting') }}</p>
      <div class="ext-consent-actions">
        <button class="btn btn-ghost btn-sm" data-testid="lv-ext-consent-cancel" @click.stop="consentOpen = false">{{ t('extPanel.consentCancel') }}</button>
        <button
          class="btn btn-primary btn-sm"
          data-testid="lv-ext-consent-agree"
          :disabled="prereq !== null || store.consentPending"
          @click.stop="onAgree"
        >
          {{ t('extPanel.consentAgree') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { useExtPanelStore } from '../../../stores/extPanel.js'
import { useAuthStore } from '../../../stores/auth.js'
import { useE2EStore } from '../../../stores/e2e.js'
import {
  disableSiteCredentials,
  requestSiteCredentialsConsent,
  siteCredentialsPrereq,
} from '../../../composables/useExtCredentials.js'
import { useI18n } from '../../../i18n/index.js'

const { t } = useI18n()
const store = useExtPanelStore()
// 读两个 store 只为让 prereq 随登录 / 加密状态响应式更新
const auth = useAuthStore()
const e2e = useE2EStore()

const visible = computed(() => store.active && store.caps.siteCredentials)
const prereq = computed(() => {
  void auth.isLoggedIn
  void e2e.isE2EEnabled
  return siteCredentialsPrereq()
})
const consentOpen = ref(false)

// 开启成功后收起条款
watch(() => store.caps.granted, (granted) => { if (granted) consentOpen.value = false })

/** 必须同步调用：扩展要借这次点击向浏览器申请权限 */
function onAgree() {
  if (prereq.value !== null) return
  requestSiteCredentialsConsent()
}

function onDisable() {
  void disableSiteCredentials()
}
</script>

<style scoped>
.ext-cred-need {
  color: var(--warning, var(--text-secondary));
}
.ext-consent {
  margin: 0 12px 12px;
  padding: 12px 14px;
  border-radius: var(--radius-md);
  background: var(--surface-alt);
  font-size: 13px;
  line-height: 1.6;
  color: var(--text-secondary);
}
.ext-consent-title {
  font-weight: 600;
  color: var(--text);
  margin-bottom: 4px;
}
.ext-consent p { margin: 6px 0; }
.ext-consent ul { margin: 4px 0 6px; padding-left: 18px; list-style: disc; }
.ext-consent li { margin: 2px 0; display: list-item; }
.ext-consent a { color: var(--primary); }
.ext-consent-waiting { color: var(--primary); }
.ext-consent-actions {
  display: flex;
  justify-content: flex-end;
  gap: 8px;
  margin-top: 8px;
}
</style>
