<template>
  <div class="modal-mask" role="dialog" aria-modal="true" :aria-label="t('e2e.unlockData')" :class="{ open }" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <div class="modal modal-sm">
      <div class="modal-head">
        <span class="modal-title"><span aria-hidden="true" v-html="I.password" class="sp-icon"></span> {{ mode === 'bind' ? t('e2e.bindTitle') : mode === 'recover' ? t('e2e.recoverTitle') : mode === 'reset' ? t('e2e.resetMasterPassword') : mode === 'changePw' ? t('settings.changeMasterPassword') : t('e2e.unlockData') }}</span>
      </div>
      <div class="modal-body">
        <!-- 解锁模式 -->
        <template v-if="mode === 'unlock'">
          <div class="e2e-info">
            <p>{{ t('e2e.unlockIntro') }}</p>
          </div>
          <!-- 2026-11-14 审计 #4：云端 canary 查询失败时不再静默当「云端无状态」，
               必须给用户可见提示，避免误覆盖或误判未启用加密。 -->
          <div v-if="e2e.canaryQueryError && e2e.canaryQueryError.value" class="e2e-error" role="alert">
            {{ t('e2e.canaryQueryError') }}
          </div>
          <div v-if="e2e.isBiometricEnrolled.value && bioAvailable" class="form-group">
            <button class="btn btn-primary btn-block" :disabled="bioLoading" @click="onBiometricUnlock">
              <span aria-hidden="true" v-html="I.lock"></span> {{ bioLoading ? t('e2e.verifying') : t('settings.biometricUnlock') }}
            </button>
            <div class="e2e-separator" style="display:flex;align-items:center;gap:10px;margin:12px 0;color:var(--text-muted);font-size:0.8rem">
              <span style="flex:1;height:1px;background:var(--border)"></span>
              <span>{{ t('e2e.or') }}</span>
              <span style="flex:1;height:1px;background:var(--border)"></span>
            </div>
          </div>
          <div class="form-group">
            <div class="pw-input-wrap">
              <input :type="showPw ? 'text' : 'password'" class="form-input" data-testid="lv-e2e-unlock-password" v-model="masterPw" :placeholder="t('cards.password')" @keydown.enter="onUnlock" autofocus>
              <button class="pw-toggle" type="button" :aria-label="t('cards.showPassword')" @click="showPw = !showPw" v-html="showPw ? I.eyeOff : I.eye"></button>
            </div>
          </div>
          <div v-if="error" class="e2e-error">{{ error }}</div>
          <div class="e2e-link" @click="enterReset">{{ t('e2e.forgotRecoveryReset') }}</div>
        </template>

        <!-- 重置模式（必须 v-else-if，否则 changePw 模式会误渲染本块） -->
        <template v-else-if="mode === 'reset'">
          <div class="e2e-info e2e-warn">
            <p>{{ t('e2e.resetIntro1') }}</p>
            <p style="margin-top:6px">{{ t('e2e.resetIntro2') }}</p>
          </div>
          <div class="form-group">
            <label class="form-label">{{ t('e2e.recoveryKeyLabel') }}</label>
            <div class="pw-input-wrap">
              <input :type="showRk ? 'text' : 'password'" class="form-input" v-model="recoveryKey" placeholder="XXXX-XXXX-XXXX-XXXX-XXXX-XXXX" @keydown.enter="onReset" autocomplete="off">
              <button class="pw-toggle" type="button" :aria-label="t('cards.showPassword')" @click="showRk = !showRk" v-html="showRk ? I.eyeOff : I.eye"></button>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">{{ t('e2e.newMasterPwLabel') }}</label>
            <div class="pw-input-wrap">
              <input :type="showPw ? 'text' : 'password'" class="form-input" v-model="newPw" :placeholder="t('e2e.newMasterPwPlaceholder')" @keydown.enter="onReset">
              <button class="pw-toggle" type="button" :aria-label="t('cards.showPassword')" @click="showPw = !showPw" v-html="showPw ? I.eyeOff : I.eye"></button>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">{{ t('e2e.confirmNewPwLabel') }}</label>
            <div class="pw-input-wrap">
              <input :type="showPw2 ? 'text' : 'password'" class="form-input" v-model="newPw2" :placeholder="t('e2e.confirmNewPwPlaceholder')" @keydown.enter="onReset">
              <button class="pw-toggle" type="button" :aria-label="t('cards.showPassword')" @click="showPw2 = !showPw2" v-html="showPw2 ? I.eyeOff : I.eye"></button>
            </div>
          </div>
          <div v-if="error" class="e2e-error">{{ error }}</div>
          <div v-else-if="newPw.length > 0 && newPw.length < 8" class="e2e-error" style="background:transparent;padding:4px 8px;font-size:0.75rem">{{ t('e2e.pwRemaining', { n: 8 - newPw.length }) }}</div>
          <div v-else-if="isWeakPassword(newPw)" class="e2e-error" data-testid="lv-master-pw-weak">{{ t('e2e.pwTooWeak') }}</div>
          <div class="e2e-link" @click="enterUnlock">← {{ t('e2e.backToUnlock') }}</div>
        </template>

        <!-- 补绑恢复密钥 / 找回旧主密码加密的内容：都只要输入一项 -->
        <template v-if="mode === 'bind' || mode === 'recover'">
          <div class="e2e-info">
            <p>{{ mode === 'bind' ? t('e2e.bindIntro') : t('e2e.recoverIntro') }}</p>
          </div>
          <div class="form-group">
            <label class="form-label">{{ mode === 'bind' ? t('e2e.recoveryKeyLabel') : t('e2e.oldMasterPwLabel') }}</label>
            <div class="pw-input-wrap">
              <input :type="showRk ? 'text' : 'password'" class="form-input" data-testid="lv-e2e-secret" v-model="secret" :placeholder="mode === 'bind' ? 'XXXX-XXXX-XXXX-XXXX-XXXX-XXXX' : t('e2e.oldMasterPwPlaceholder')" @keydown.enter="onSecret" autocomplete="off">
              <button class="pw-toggle" type="button" :aria-label="t('cards.showPassword')" @click="showRk = !showRk" v-html="showRk ? I.eyeOff : I.eye"></button>
            </div>
          </div>
          <div v-if="error" class="e2e-error">{{ error }}</div>
        </template>

        <!-- 修改主密码模式 -->
        <template v-if="mode === 'changePw'">
          <div class="e2e-info">
            <p>{{ t('e2e.changePwIntro1') }}</p>
            <p style="margin-top:6px">{{ t('e2e.changePwIntro2') }}</p>
          </div>
          <div v-if="alreadyUnlocked" class="e2e-info">
            <p>{{ t('e2e.changePwAlreadyUnlocked') }}</p>
          </div>
          <div v-else class="form-group">
            <label class="form-label">{{ t('e2e.oldMasterPwLabel') }}</label>
            <div class="pw-input-wrap">
              <input :type="showOldPw ? 'text' : 'password'" class="form-input" data-testid="lv-e2e-changepw-old" v-model="oldPw" :placeholder="t('e2e.currentMasterPwPlaceholder')" @keydown.enter="onChangePw" autofocus>
              <button class="pw-toggle" type="button" :aria-label="t('cards.showPassword')" @click="showOldPw = !showOldPw" v-html="showOldPw ? I.eyeOff : I.eye"></button>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">{{ t('e2e.newMasterPwLabel') }}</label>
            <div class="pw-input-wrap">
              <input :type="showPw ? 'text' : 'password'" class="form-input" data-testid="lv-e2e-changepw-new" v-model="newPw" :placeholder="t('e2e.newMasterPwPlaceholder')" @keydown.enter="onChangePw">
              <button class="pw-toggle" type="button" :aria-label="t('cards.showPassword')" @click="showPw = !showPw" v-html="showPw ? I.eyeOff : I.eye"></button>
            </div>
          </div>
          <div class="form-group">
            <label class="form-label">{{ t('e2e.confirmNewPwLabel') }}</label>
            <div class="pw-input-wrap">
              <input :type="showPw2 ? 'text' : 'password'" class="form-input" data-testid="lv-e2e-changepw-new2" v-model="newPw2" :placeholder="t('e2e.confirmNewPwPlaceholder')" @keydown.enter="onChangePw">
              <button class="pw-toggle" type="button" :aria-label="t('cards.showPassword')" @click="showPw2 = !showPw2" v-html="showPw2 ? I.eyeOff : I.eye"></button>
            </div>
          </div>
          <div v-if="error" class="e2e-error">{{ error }}</div>
          <div v-else-if="newPw.length > 0 && newPw.length < 8" class="e2e-error" style="background:transparent;padding:4px 8px;font-size:0.75rem">{{ t('e2e.pwRemaining', { n: 8 - newPw.length }) }}</div>
          <div v-else-if="isWeakPassword(newPw)" class="e2e-error" data-testid="lv-master-pw-weak">{{ t('e2e.pwTooWeak') }}</div>
          <div class="e2e-link" @click="enterUnlock">← {{ t('e2e.backToUnlock') }}</div>
        </template>
      </div>
      <div class="modal-foot">
        <template v-if="mode === 'unlock'">
          <button class="btn btn-primary" data-testid="lv-e2e-unlock-submit" :disabled="!masterPw" @click="onUnlock">{{ t('settings.unlock') }}</button>
          <button class="btn btn-secondary" :disabled="loading" @click="onCancel">{{ t('e2e.skip') }}</button>
        </template>
        <template v-else-if="mode === 'reset'">
          <button class="btn btn-primary" :disabled="!canReset || loading" @click="onReset">{{ loading ? t('e2e.resetting') : t('e2e.resetMasterPassword') }}</button>
          <button class="btn btn-secondary" :disabled="loading" @click="onCancel">{{ t('common.cancel') }}</button>
        </template>
        <template v-if="mode === 'bind' || mode === 'recover'">
          <button class="btn btn-primary" data-testid="lv-e2e-secret-submit" :disabled="!secret.trim() || loading" @click="onSecret">{{ loading ? t('e2e.verifying') : mode === 'bind' ? t('e2e.bindSubmit') : t('e2e.recoverSubmit') }}</button>
          <button class="btn btn-secondary" :disabled="loading" @click="onCancel">{{ t('common.cancel') }}</button>
        </template>
        <template v-if="mode === 'changePw'">
          <button class="btn btn-primary" data-testid="lv-e2e-changepw-submit" :disabled="!canChangePw || loading" @click="onChangePw">{{ loading ? t('e2e.reencrypting') : t('settings.changeMasterPassword') }}</button>
          <button class="btn btn-secondary" @click="onCancel">{{ t('common.cancel') }}</button>
        </template>
      </div>
    </div>
  </div>
</template>
<script setup lang="ts">
import { ref, computed, watch, nextTick } from 'vue'
import { I } from '../../config/icons.js'
import { useE2E, clearCanaryQueryError } from '../../composables/domain/useE2E.js'
import { showConfirm, toast, toastWithAction } from '../../lib/toast.js'
import { recoveryKeyEmptyError, newPasswordLengthError, newPasswordMismatchError, oldPasswordEmptyError } from './validatePwResetInput.js'
import { t } from '../../i18n/index.js'
import { isUsablePassword, isWeakPassword } from '../../lib/passwordStrength.js'
import { useE2EStore } from '../../stores/e2e.js'
import { useUIStore, type E2EUnlockInitialMode } from '../../stores/ui.js'
import { safeGetItem, safeSetItem } from '../../lib/storageSafe.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'

const props = defineProps<{ open: boolean; initialMode?: E2EUnlockInitialMode }>()
const emit = defineEmits<{ close: []; unlocked: [] }>()

const BIND_HINT = 'lv_e2e_bind_hint'
const e2e = useE2E()
const ui = useUIStore()
const mode = ref<E2EUnlockInitialMode>(props.initialMode ?? 'unlock')
const masterPw = ref('')
const recoveryKey = ref('')
const secret = ref('')
const newPw = ref('')
const newPw2 = ref('')
const oldPw = ref('')
const showPw = ref(false)
const showPw2 = ref(false)
const showOldPw = ref(false)
const showRk = ref(false)
const error = ref('')
const loading = ref(false)
const bioAvailable = ref(false)
const bioLoading = ref(false)

// onBiometricUnlock 跨 await 解锁窗口的 orphan 竞态守门：与 VaultUnlockModal 同根漏守。
// 弹窗已录入指纹且可用时 watch(props.open) 正向分支 nextTick 起指纹链，await navigator.credentials.get
// 是平台模态秒级阻塞窗口——此期间用户可点遮罩 onCancel emit('close')。本组件裸挂无外层 v-if，
// 关闭后实例常驻、负向分支仅重置 ref 不短路在途异步。指纹后续 resolve → unlock → emit('unlocked')
// 仍触发 → App.vue onE2EUnlocked 跑 drainPendingUnlock+debouncedSync，取消语义被吞（key 进内存）。
// 代际 token 对齐 ChildBookmarkEditModal._loadGen / VaultUnlockModal._bioGen 模式：
// 每次 onBiometricUnlock 自增 gen 使旧 await 的 emit 短路；watch 负向分支推进 gen 让关闭时在途链失效。
let _bioGen = 0

// onUnlock/onReset/onChangePw 密码路径跨 await 解锁窗口的 orphan 竞态守门：与 onBiometricUnlock
// 同根漏守（bug1 commit 803f16be 只修指纹路径，密码路径未触及）。onReset 经 resetWithRecoveryKey
// 含 3×PBKDF2 + 重写 canary +（登录用户）Supabase upsert 网络往返；onChangePw 经 changeMasterPassword
// 含 3×PBKDF2 + 重加密本机所有数据 + push 新 key 密文到云——弱网数秒 awaiting 窗口。此期间用户可点
// 遮罩 onCancel emit('close') 使 store.modals.e2eUnlock=false。watch 负向分支 reset loading.value=false
// 恰好绕过 onUnlock/onReset/onChangePw 顶部 `if (loading.value) return` 守门——await 完成后 if (ok) 的
// emit('unlocked') 仍触发 → App.vue onE2EUnlocked 跑 drainPendingUnlock(true)+debouncedSync，取消语义
// 被吞（key 进内存 + 敏感字段推云）。代际 token 对齐 _bioGen 模式：每次密码路径自增 gen 使旧 await 的
// emit 短路；watch 负向分支推进 gen 让关闭时在途链失效。
let _pwGen = 0

const alreadyUnlocked = computed(() => !!e2e.isUnlocked.value)

const canReset = computed(() =>
  recoveryKey.value.trim().length > 0 &&
  isUsablePassword(newPw.value) &&
  newPw.value === newPw2.value
)

const canChangePw = computed(() =>
  (alreadyUnlocked.value || oldPw.value.length > 0) &&
  isUsablePassword(newPw.value) &&
  newPw.value === newPw2.value
)

watch(() => props.open, (isOpen) => {
  if (!isOpen) {
    mode.value = props.initialMode ?? 'unlock'
    masterPw.value = ''
    recoveryKey.value = ''
    secret.value = ''
    newPw.value = ''
    newPw2.value = ''
    oldPw.value = ''
    showPw.value = false
    showPw2.value = false
    showOldPw.value = false
    showRk.value = false
    error.value = ''
    loading.value = false
    bioLoading.value = false
    // 关闭时推进代际 token，短路在途 onBiometricUnlock 的 emit（取消语义生效）
    _bioGen++
    // 同步推进密码路径代际 token，短路在途 onUnlock/onReset/onChangePw 的 emit
    _pwGen++
  } else {
    mode.value = props.initialMode ?? 'unlock'
    bioAvailable.value = e2e.isBiometricAvailable()
    if (e2e.isBiometricEnrolled.value && bioAvailable.value && mode.value === 'unlock') {
      nextTick(() => onBiometricUnlock())
    }
  }
})

function enterReset() {
  mode.value = 'reset'
  error.value = ''
}

function enterUnlock() {
  mode.value = 'unlock'
  error.value = ''
}

/** 老用户的恢复密钥还不能找回密码：解锁后提醒一次，之后在设置里可随时绑定 */
function hintBind() {
  if (e2e.recoveryState?.value !== 'unbound' || safeGetItem(BIND_HINT)) return
  safeSetItem(BIND_HINT, '1')
  toastWithAction(t('e2e.bindHint'), t('e2e.bindSubmit'), () => {
    ui.e2eUnlockInitialMode = 'bind'
    ui.modals.e2eUnlock = true
  }, 12000)
}

async function onUnlock() {
  if (loading.value) return
  // 代际 token 防跨取消 await 窗口 orphan emit：watch 负向分支会推进 _pwGen 让旧 await 短路
  const localGen = ++_pwGen
  loading.value = true
  error.value = ''
  const ok = await e2e.unlock(masterPw.value)
  // await 期间用户可能已点遮罩取消（watch 负向分支已推进 _pwGen）
  if (localGen !== _pwGen) {
    // 取消只锁当前页：e2e.lock() 是「主动锁定」，会让其他标签页一起锁
    if (ok) useE2EStore().lock()
    loading.value = false
    return
  }
  loading.value = false
  if (ok) {
    emit('unlocked')
    emit('close')
    hintBind()
  } else {
    error.value = t('e2e.masterPwWrong')
  }
}

async function onReset() {
  if (loading.value) return
  error.value = ''
  const rkErr = recoveryKeyEmptyError(recoveryKey.value)
  if (rkErr) { error.value = rkErr; return }
  const pwLenErr = newPasswordLengthError(newPw.value) || (isWeakPassword(newPw.value) ? t('e2e.pwTooWeak') : null)
  if (pwLenErr) { error.value = pwLenErr; return }
  const pwMismatchErr = newPasswordMismatchError(newPw.value, newPw2.value)
  if (pwMismatchErr) { error.value = pwMismatchErr; return }
  // 代际 token 防跨取消 await 窗口 orphan emit（重置路径含云端 upsert，弱网数秒 awaiting 窗口）
  const localGen = ++_pwGen
  loading.value = true
  const ok = await e2e.resetWithRecoveryKey(recoveryKey.value.trim(), newPw.value)
  // await 期间用户可能已点遮罩取消（watch 负向分支已推进 _pwGen）
  if (localGen !== _pwGen) { loading.value = false; return }
  loading.value = false
  if (ok) {
    if (e2e.lostKeys?.value) toast(t('e2e.resetLostToast'), false)
    emit('unlocked')
    emit('close')
  } else {
    error.value = e2e.canaryQueryError?.value ? t('e2e.canaryQueryError') : t('e2e.resetFailed')
  }
}

async function onSecret() {
  const value = secret.value.trim()
  if (loading.value || !value) return
  const localGen = ++_pwGen
  const bind = mode.value === 'bind'
  loading.value = true
  error.value = ''
  const ok = bind ? await e2e.bindRecoveryKey(value) : await e2e.recoverLostKey(secret.value)
  if (localGen !== _pwGen) return
  loading.value = false
  if (!ok) { error.value = bind ? t('e2e.bindFailed') : t('e2e.recoverFailed'); return }
  toast(bind ? t('e2e.bindDone') : t('e2e.recoverDone'), true)
  emit('close')
}

async function onChangePw() {
  if (loading.value) return
  error.value = ''
  if (!alreadyUnlocked.value) {
    const oldErr = oldPasswordEmptyError(oldPw.value)
    if (oldErr) { error.value = oldErr; return }
  }
  const pwLenErr = newPasswordLengthError(newPw.value) || (isWeakPassword(newPw.value) ? t('e2e.pwTooWeak') : null)
  if (pwLenErr) { error.value = pwLenErr; return }
  const pwMismatchErr = newPasswordMismatchError(newPw.value, newPw2.value)
  if (pwMismatchErr) { error.value = pwMismatchErr; return }
  // 代际 token 防跨取消 await 窗口 orphan emit（changeMasterPassword 重加密本机全部数据 + 推新 key 密文到云，弱网数秒 awaiting 窗口）
  const localGen = ++_pwGen
  loading.value = true
  const ok = await e2e.changeMasterPassword(alreadyUnlocked.value ? '' : oldPw.value, newPw.value)
  // await 期间用户可能已点遮罩取消（watch 负向分支已推进 _pwGen）——不短路会继续 await showConfirm + emit('unlocked')
  if (localGen !== _pwGen) { loading.value = false; return }
  loading.value = false
  if (ok) {
    if (e2e.cloudCanaryStale.value) {
      // 云端暂时没写上：会自动补传，补上之前加密内容不会上云，其他设备仍用旧主密码
      await showConfirm(
        t('e2e.changePwCloudStaleConfirm')
      )
    }
    emit('unlocked')
    emit('close')
  } else {
    error.value = t('e2e.changePwFailed')
  }
}

function onCancel() {
  if (loading.value) return
  // 关闭时清掉一次性查询失败提示（下次打开重新判定）
  try { clearCanaryQueryError() } catch { /* ignore */ }
  emit('close')
}

async function onBiometricUnlock() {
  if (bioLoading.value || loading.value) return
  const localGen = ++_bioGen
  bioLoading.value = true
  error.value = ''
  const pw = await e2e.unlockWithBiometric()
  // await 指纹平台模态秒级窗口期间用户可能已点遮罩取消（watch 负向分支已推进 _bioGen）
  if (localGen !== _bioGen) { bioLoading.value = false; return }
  if (!pw) {
    bioLoading.value = false
    // 用户取消静默，不设 error；失败带提示
    return
  }
  const ok = await e2e.unlock(pw)
  // 二次 await 后再判一次 gen：unlock 期间用户也可能取消
  if (localGen !== _bioGen) {
    // 取消只锁当前页：e2e.lock() 是「主动锁定」，会让其他标签页一起锁
    if (ok) useE2EStore().lock()
    bioLoading.value = false
    return
  }
  bioLoading.value = false
  if (ok) {
    emit('unlocked')
    emit('close')
  } else {
    error.value = t('e2e.biometricUnlockFailed')
  }
}

// 遮罩关闭统一走 useMaskClose：只有「在遮罩上按下、又在遮罩上松开」才算点击外部。
// 裸 @click.self 的坑：在弹窗内按下、滑到遮罩上松开时，click 事件的 target 是两者的
// 共同祖先（遮罩），.self 判定照样通过 -> 误关闭，正在填的内容全丢。
const { onMaskMouseDown, onMaskClick } = useMaskClose(onCancel)
</script>
