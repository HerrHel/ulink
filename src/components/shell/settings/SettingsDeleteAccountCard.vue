<template>
  <div class="sp-card sp-danger-card">
    <div class="sp-card-head text-danger">{{ t('settings.danger') }}</div>
    <div class="sp-card-row">
      <div class="sp-row-meta">
        <span class="sp-row-title text-danger">{{ t('settings.deleteAccount') }}</span>
        <span class="sp-row-desc">{{ t('settings.deleteAccountDesc') }}</span>
      </div>
      <div v-if="!verificationId" class="sp-row-ctrl">
        <button
          type="button" class="btn btn-danger btn-sm" data-testid="lv-delete-account"
          :disabled="busy" :aria-label="t('settings.deleteAccount')" @click.stop="onStart"
        >
          {{ busy ? t('modal.auth.sending') : t('settings.actDelete') }}
        </button>
      </div>
    </div>
    <form v-if="verificationId" class="sp-card-row del-form" @submit.prevent="onSubmit">
      <p class="sp-row-desc del-hint" role="status">{{ t('settings.deleteAccountCodeSent', { email: sentTo }) }}</p>
      <input
        ref="codeRef" v-model.trim="code" class="form-input del-code" type="text"
        maxlength="6" inputmode="numeric" autocomplete="one-time-code" data-testid="lv-delete-account-code"
        :placeholder="t('settings.deleteAccountCodePlaceholder')" :aria-label="t('settings.deleteAccountCodePlaceholder')"
      />
      <button type="submit" class="btn btn-danger btn-sm" data-testid="lv-delete-account-submit" :disabled="busy || code.length < 6">
        {{ deleting ? t('settings.deleteAccountDoing') : t('settings.deleteAccountSubmit') }}
      </button>
      <button type="button" class="btn btn-ghost btn-sm" :disabled="busy || cooldown > 0" @click="sendCode">
        {{ cooldown > 0 ? t('settings.deleteAccountResendIn', { n: cooldown }) : t('settings.deleteAccountResend') }}
      </button>
      <button type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="reset">{{ t('common.cancel') }}</button>
    </form>
  </div>
</template>

<script setup lang="ts">
/** 设置面板「账号与安全」末尾的注销卡片：说明后果 → 往账号邮箱发验证码 → 输对才注销（服务端强制核对）。 */
import { computed, nextTick, onBeforeUnmount, ref } from 'vue'
import { toast, showConfirm } from '../../../lib/toast.js'
import { purgeAccount, requestPurgeCode, type AccountDeletionError } from '../../../composables/domain/useAccountDeletion.js'
import { useEntitlement } from '../../../composables/domain/useEntitlement.js'
import { daysUntilExpiry } from '../../../lib/renewal.js'
import { t } from '../../../i18n/index.js'
import { useSettingsContext } from './settingsContext.js'

const { auth } = useSettingsContext()
const { isPaid, expiresAt, refresh } = useEntitlement()

const sending = ref(false)
const deleting = ref(false)
const busy = computed(() => sending.value || deleting.value)
const verificationId = ref('')
/** 验证码发往的邮箱：提交时用同一个 */
const sentTo = ref('')
const code = ref('')
const codeRef = ref<HTMLInputElement | null>(null)
const cooldown = ref(0)
let timer: ReturnType<typeof setInterval> | undefined

function reset() {
  verificationId.value = ''
  code.value = ''
}

function startCooldown() {
  clearInterval(timer)
  cooldown.value = 60
  timer = setInterval(() => { if (--cooldown.value <= 0) clearInterval(timer) }, 1000)
}
onBeforeUnmount(() => clearInterval(timer))

function showError(error: AccountDeletionError | undefined, fallback: string) {
  toast(error === 'rate_limited' ? t('settings.deleteAccountTooMany')
    : error === 'code_invalid' ? t('settings.deleteAccountCodeWrong') : fallback, false)
}

async function sendCode() {
  if (busy.value) return
  sending.value = true
  try {
    const email = auth.userEmail
    const r = await requestPurgeCode(email)
    if (!r.verificationId) {
      showError(r.error, t('settings.deleteAccountCodeFailed'))
      return
    }
    verificationId.value = r.verificationId
    sentTo.value = email
    code.value = ''
    startCooldown()
    await nextTick()
    codeRef.value?.focus()
  } finally {
    sending.value = false
  }
}

async function onStart() {
  if (busy.value) return
  if (!auth.userEmail) {
    toast(t('settings.deleteAccountNoEmail'), false)
    return
  }
  // 会员会随账号一起清掉：先取最新权益，仍在有效期内就在确认框里写明（取不到用已有状态）
  await refresh().catch(() => {})
  const left = daysUntilExpiry(expiresAt.value)
  const notice = !isPaid.value ? ''
    : left === null ? t('settings.deleteAccountProForever')
      : t('settings.deleteAccountPro', { n: left, date: new Date(expiresAt.value!).toLocaleDateString() })
  if (!(await showConfirm([notice, t('settings.deleteAccountConfirm')].filter(Boolean).join('\n\n'), true))) return
  await sendCode()
}

async function onSubmit() {
  if (busy.value || code.value.length < 6) return
  deleting.value = true
  try {
    const r = await purgeAccount({ email: sentTo.value, verificationId: verificationId.value, code: code.value })
    if (r.ok) {
      const done = t(r.imagesComplete === false ? 'settings.deleteAccountDoneImagesLater' : 'settings.deleteAccountDone')
      toast(r.accountPendingDeletion ? `${done} ${t('settings.deleteAccountDonePending')}` : done)
      // 重新加载，确保内存里的 store 也被清空
      setTimeout(() => location.reload(), 1200)
    } else {
      // 验证码用过即失效，除了输错以外都要重新获取
      if (r.error !== 'code_invalid' && r.error !== 'rate_limited') reset()
      showError(r.error, t('settings.deleteAccountFailed'))
    }
  } finally {
    deleting.value = false
  }
}
</script>

<style scoped>
.del-form { flex-wrap: wrap; justify-content: flex-start; gap: 8px; }
.del-hint { flex: 1 0 100%; margin: 0; }
.del-code { width: 130px; }
</style>
