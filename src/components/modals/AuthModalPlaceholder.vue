<!-- 登录弹窗的分包还没下载完时的占位：点了登录要立刻有反馈，否则弱网用户会以为按钮坏了。
     常驻挂载，只在 authModalOpen 时显示；Vue 把它用作 errorComponent 时会传入 error。 -->
<template>
  <div
    v-if="auth.authModalOpen"
    class="modal-mask open auth-ph"
    role="dialog"
    aria-modal="true"
    :aria-label="t('modal.auth.ariaLabel')"
    data-testid="lv-auth-placeholder"
    @click.self="close"
  >
    <div class="modal modal-md">
      <div class="modal-head">
        <h2>{{ t('settings.loginRegister') }}</h2>
        <button class="modal-close" type="button" :title="t('common.close')" :aria-label="t('common.close')" @click="close" v-html="I.close"></button>
      </div>
      <div class="modal-body auth-ph-body">
        <span v-if="!error" class="auth-ph-spin" aria-hidden="true"></span>
        <p role="status">{{ t(error ? 'modal.auth.openFailed' : 'modal.auth.opening') }}</p>
        <button v-if="error" type="button" class="btn btn-primary" @click="reload">{{ t('modal.auth.reload') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { I } from '../../config/icons.js'
import { useI18n } from '../../i18n/index.js'
import { useAuthStore } from '../../stores/auth.js'

defineProps<{ error?: Error }>()

const { t } = useI18n()
const auth = useAuthStore()

function close() { auth.authModalOpen = false }
function reload() { window.location.reload() }
</script>

<style scoped>
/* 分包马上就到时不闪一下占位 */
.auth-ph { animation: auth-ph-in 0.15s ease 0.15s backwards; }
.auth-ph-body {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 14px;
  min-height: 220px;
  color: var(--text-secondary);
}
.auth-ph-body p { margin: 0; }
.auth-ph-spin {
  width: 26px;
  height: 26px;
  border: 3px solid var(--border-light);
  border-top-color: var(--accent);
  border-radius: 50%;
  animation: auth-ph-spin 0.8s linear infinite;
}
@keyframes auth-ph-in { from { opacity: 0; } }
@keyframes auth-ph-spin { to { transform: rotate(360deg); } }
</style>
