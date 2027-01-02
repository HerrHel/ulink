<template>
  <!-- 反馈 / 建议 弹窗：直接填写内容提交到企业邮箱（保留复制 / mailto 兜底） -->
  <Teleport to="body">
    <Transition name="modal">
      <div v-if="uiStore.overlays.feedback" class="modal-mask open" role="dialog" aria-modal="true" :aria-label="title" @mousedown="onFeedbackMaskMouseDown" @click="onFeedbackMaskClick">
        <div class="modal modal-sm">
          <div class="modal-head">
            <h2>{{ title }}</h2>
            <button type="button" class="modal-close" :title="t('common.close')" :aria-label="t('common.close')" @click="uiStore.overlays.feedback = false" v-html="I.close"></button>
          </div>
          <div class="modal-body">
            <p class="sp-feedback-hint">{{ refundId ? t('settings.refundHint') : auth.isLoggedIn ? t('settings.feedbackHintUser') : t('settings.feedbackHintGuest') }}</p>
            <textarea
              ref="feedbackTextEl"
              class="form-textarea sp-feedback-text"
              rows="5"
              maxlength="2000"
              :placeholder="t('settings.feedbackPlaceholder')"
              :aria-label="title"
              v-model="feedbackText"
              @paste="onPaste"
            ></textarea>
            <!-- 按钮被禁用时必须给出原因：只显示计数的话，用户不知道还差几个字 -->
            <div class="sp-feedback-meta" :class="{ 'sp-feedback-short': feedbackTooShort }">
              {{ feedbackTooShort ? t('settings.feedbackTooShort') : t('settings.feedbackCount', { n: feedbackText.length }) }}
            </div>
            <div v-if="auth.isLoggedIn" class="sp-feedback-shots">
              <div v-for="(src, i) in images" :key="src" class="sp-feedback-shot">
                <img :src="src" :alt="t('settings.feedbackShot', { n: i + 1 })" />
                <button type="button" :aria-label="t('settings.feedbackShotRemove', { n: i + 1 })" :title="t('settings.feedbackShotRemove', { n: i + 1 })" @click="images.splice(i, 1)" v-html="I.close"></button>
              </div>
              <button v-if="images.length < MAX_IMAGES" type="button" class="btn btn-secondary btn-sm" :disabled="imageBusy" @click="fileEl?.click()">{{ imageBusy ? t('settings.feedbackShotBusy') : t('settings.feedbackShotAdd') }}</button>
              <span class="sp-feedback-shot-hint">{{ t('settings.feedbackShotHint') }}</span>
              <input ref="fileEl" type="file" accept="image/png,image/jpeg,image/webp" multiple hidden data-testid="feedback-file" @change="onPick" />
            </div>
            <label class="form-label" for="lv-feedback-contact">{{ t('settings.feedbackContact') }}</label>
            <input
              id="lv-feedback-contact"
              class="form-input sp-feedback-contact"
              type="text"
              maxlength="200"
              :placeholder="t('settings.feedbackContactPlaceholder')"
              v-model="feedbackContact"
            />
            <!-- honeypot：真人看不到也填不到，机器人填了就在服务端被静默丢弃。
                 隐藏样式在本文件 scoped 里，丢了会让真人误填、反馈被吞（E2E 有断言） -->
            <input class="sp-feedback-hp" type="text" tabindex="-1" autocomplete="off" aria-hidden="true" v-model="feedbackHoneypot" />
            <!-- 图形人机验证（CloudBase auth captcha，按需挑战：服务端回 captcha_required 才出现） -->
            <div v-if="captcha.visible" class="sp-feedback-captcha">
              <div class="sp-feedback-captcha-label">{{ t('settings.captchaPrompt') }}</div>
              <div class="sp-feedback-captcha-row">
                <img
                  v-if="captcha.imageData"
                  :src="captcha.imageData"
                  class="sp-feedback-captcha-img"
                  :alt="t('settings.captchaPrompt')"
                  @click="refreshCaptcha"
                />
                <input
                  id="lv-feedback-captcha"
                  v-model="captcha.input"
                  class="form-input sp-feedback-captcha-input"
                  type="text"
                  maxlength="8"
                  autocomplete="off"
                  :placeholder="t('settings.captchaPlaceholder')"
                  @keyup.enter="submitCaptchaAndRetry"
                />
              </div>
              <button type="button" class="sp-feedback-link" :disabled="captcha.busy" @click="refreshCaptcha">
                {{ t('settings.captchaRefresh') }}
              </button>
            </div>
          </div>
          <div class="modal-foot sp-feedback-foot">
            <div class="sp-feedback-mail">
              <span>{{ t('settings.feedbackOrEmail') }}</span>
              <button type="button" class="sp-feedback-link" @click="openFeedbackMail">{{ FEEDBACK_EMAIL }}</button>
              <button type="button" class="sp-feedback-copy" :title="t('settings.copyEmail')" :aria-label="t('settings.copyEmail')" @click="copyFeedbackEmail"><span aria-hidden="true" v-html="I.copy"></span></button>
            </div>
            <button class="btn btn-primary" :disabled="!canSendFeedback" @click="captcha.visible ? submitCaptchaAndRetry() : submitFeedback()">
              {{ feedbackSending ? t('settings.feedbackSending') : refundId ? t('settings.refundSend') : t('settings.feedbackSend') }}
            </button>
          </div>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<script setup lang="ts">
/**
 * 设置面板 · 反馈 / 建议弹窗（入口在「关于与帮助」页）。
 * 交易记录底部的「申请退款」也用它：uiStore.refundOrderId 非空时预填订单号与账号邮箱，审核与退款仍由人工处理。
 * 打开状态为 uiStore.overlays.feedback；每次打开自动重置表单并后台预解 PoW。
 * 人机验证：PoW 无感放行，失效时回落 CloudBase 图形验证码。
 */
import { computed, nextTick, ref, reactive, watch } from 'vue'
import { useMaskClose } from '../../../composables/ui/useMaskClose.js'
import { useUIStore } from '../../../stores/ui.js'
import { useAuthStore } from '../../../stores/auth.js'
import { invokeCbFunction, getCbFnBase, getCbAuth, ensureCbReady } from '../../../lib/cloudbase.js'
import { getApiToken } from '../../../lib/authDriver.js'
import { solvePow } from '../../../lib/pow.js'
import { toast } from '../../../lib/toast.js'
import { APP_VERSION } from '../../../version.js'
import { I } from '../../../config/icons.js'
import { t, useI18n } from '../../../i18n/index.js'

const uiStore = useUIStore()
const auth = useAuthStore()
const refundId = ref('')
const title = computed(() => refundId.value ? t('settings.refundApply') : t('settings.feedback'))

const { locale } = useI18n()

const { onMaskMouseDown: onFeedbackMaskMouseDown, onMaskClick: onFeedbackMaskClick } = useMaskClose(() => {
  uiStore.overlays.feedback = false
})

// ── 反馈（A4-007：状态进 overlays.feedback，支持 Esc / popstate）──
const FEEDBACK_EMAIL = 'support@ulink.ren'

/** 服务端错误码 → 提示文案键（未列出的错误统一走 feedbackFailed）。 */
const FEEDBACK_ERROR_KEYS: Record<string, string> = {
  message_too_short: 'settings.feedbackTooShort',
  message_too_long: 'settings.feedbackTooLong',
  rate_limited: 'settings.feedbackRateLimited',
}

const feedbackText = ref('')

const feedbackTextEl = ref<HTMLTextAreaElement | null>(null)

const feedbackContact = ref('')

const feedbackHoneypot = ref('')

const feedbackSending = ref(false)

// ── 截图（登录用户，最多 3 张；存放与保留期见 20270102000002 迁移）──
const MAX_IMAGES = 3
/** data: 地址，直接用于预览；提交时去掉前缀 */
const images = ref<string[]>([])
const imageBusy = ref(false)
const fileEl = ref<HTMLInputElement | null>(null)
/** 每次打开递增：压缩期间关掉又打开，旧图不进新表单 */
let formSeq = 0

async function addImages(files: File[]) {
  if (imageBusy.value || !files.length) return
  const seq = formSeq
  imageBusy.value = true
  try {
    // 选了图才用到，不占首屏
    const { feedbackImage } = await import('../../../lib/feedbackImage.js')
    for (const f of files) {
      if (images.value.length >= MAX_IMAGES) { toast(t('settings.feedbackShotMax'), false); break }
      const url = await feedbackImage(f).catch(() => null)
      if (seq !== formSeq) return
      if (!url) toast(t('settings.feedbackShotBad'), false)
      else if (!images.value.includes(url)) images.value.push(url)
    }
  } catch {
    toast(t('settings.feedbackShotBad'), false)
  } finally {
    if (seq === formSeq) imageBusy.value = false
  }
}

function onPick(e: Event) {
  const el = e.target as HTMLInputElement
  const files = [...(el.files || [])]
  el.value = ''
  void addImages(files)
}

function onPaste(e: ClipboardEvent) {
  const files = [...(e.clipboardData?.files || [])].filter((f) => f.type.startsWith('image/'))
  if (!files.length) return
  e.preventDefault()
  if (auth.isLoggedIn) void addImages(files)
  else toast(t('settings.feedbackShotLogin'), false)
}

/**
 * 图形人机验证（CloudBase auth captcha，按需挑战）。
 * 流程：首次提交放行 → 服务端回 captcha_required → 弹验证码 →
 * verifyCaptchaData 通过拿 captcha_token → 带 token 重交。
 * token 由网关签发（opaque + expires_in），服务端做一次性消费防重放。
 */
const captcha = reactive({
  visible: false,
  imageData: '',
  input: '',
  busy: false,
})

/** createCaptchaData 的 token（verifyCaptchaData 入参） */
let captchaChallengeToken = ''

/** verifyCaptchaData 通过后的 captcha_token（提交携带） */
let captchaVerifiedToken = ''

/**
 * PoW 无感验证（客户端后台解题，用户零感知）。
 * 流程：开弹窗即预取挑战并后台解题（~200ms）→ 提交携带解答 → 服务端验签+难度，
 * jti 一次性消费。**有效 PoW 直接放行**（跳过图形验证码）；缺失/失效才回落
 * captcha_required 图形验证码兜底。
 */
type PowChallenge = { challenge: string; difficulty: number; exp: number; jti: string; signature: string }

type PowSolution = PowChallenge & { nonce: string }

let powStash: PowSolution | null = null

async function fetchPowChallenge(): Promise<PowChallenge | null> {
  try {
    const base = getCbFnBase()
    if (!base) return null
    const res = await fetch(`${base}/send-feedback`, { method: 'GET' })
    const d = (await res.json().catch(() => ({}))) as { pow?: PowChallenge }
    return d?.pow?.challenge ? d.pow : null
  } catch {
    return null
  }
}

async function solvePowChallenge(ch: PowChallenge): Promise<PowSolution | null> {
  const nonce = await solvePow(ch.challenge, ch.difficulty)
  return nonce ? { ...ch, nonce } : null
}

/** 取一份 PoW 解答；stash 用后即清（jti 一次性，服务端防重放） */
async function ensurePowSolution(): Promise<PowSolution | null> {
  if (powStash) {
    const s = powStash
    powStash = null
    return s
  }
  const ch = await fetchPowChallenge()
  return ch ? solvePowChallenge(ch) : null
}

/** 后台预解题（开弹窗时调用，提交时零等待）；失败静默——提交时现解或回落图形验证 */
async function primePow(): Promise<void> {
  try {
    const ch = await fetchPowChallenge()
    if (!ch) return
    powStash = await solvePowChallenge(ch)
  } catch {
    /* 预解失败静默 */
  }
}

/** 正文最小长度（与 Edge Function 的 MIN_MESSAGE 保持一致）。 */
const MIN_FEEDBACK = 5

const canSendFeedback = computed(
  () =>
    feedbackText.value.trim().length >= MIN_FEEDBACK &&
    !feedbackSending.value &&
    !imageBusy.value &&
    (!captcha.visible || captcha.input.trim().length > 0),
)

/** 已输入但未达最小长度——此时按钮是禁用的，必须让用户知道原因。 */
const feedbackTooShort = computed(() => {
  const n = feedbackText.value.trim().length
  return n > 0 && n < MIN_FEEDBACK
})

/** 弹窗每次打开：清空表单与验证状态，并后台预解 PoW（用户打字期间解完，提交零等待、零感知） */
function resetFeedbackForm() {
  formSeq++
  images.value = []
  imageBusy.value = false
  refundId.value = uiStore.refundOrderId
  uiStore.refundOrderId = ''
  feedbackText.value = refundId.value ? t('settings.refundDraft', { id: refundId.value }) : ''
  feedbackContact.value = refundId.value ? auth.user?.email || '' : ''
  feedbackHoneypot.value = ''
  captcha.visible = false
  captcha.imageData = ''
  captcha.input = ''
  captchaChallengeToken = ''
  captchaVerifiedToken = ''
  void primePow()
}

watch(() => uiStore.overlays.feedback, (open) => {
  if (!open) return
  resetFeedbackForm()
  // 触屏不自动聚焦，避免键盘一弹出就盖住弹窗
  if (!uiStore.touchUi) void nextTick(() => feedbackTextEl.value?.focus())
}, { immediate: true })

// ── 图形人机验证（CloudBase auth captcha）──
type CbAuthCaptcha = {
  createCaptchaData: (p: { state?: string }) => Promise<{ data?: string; token?: string }>
  verifyCaptchaData: (p: { token: string; key: string }) => Promise<{ data?: { captcha_token?: string }; captcha_token?: string }>
}

/** 拉起图形验证码（服务端 captcha_required 或主动挑战） */
async function startCaptcha(): Promise<void> {
  try {
    await ensureCbReady()
    const auth = getCbAuth() as CbAuthCaptcha | null
    if (!auth?.createCaptchaData) throw new Error('captcha unavailable')
    const r = await auth.createCaptchaData({ state: 'feedback' })
    if (!r?.data || !r?.token) throw new Error('captcha empty')
    captchaChallengeToken = r.token
    captcha.imageData = r.data
    captcha.input = ''
    captcha.visible = true
    nextTick(() => document.getElementById('lv-feedback-captcha')?.focus())
  } catch {
    toast(t('settings.feedbackFailed'), false)
  }
}

/** 刷新验证码图（看不清换一张） */
async function refreshCaptcha(): Promise<void> {
  if (captcha.busy) return
  captcha.busy = true
  try {
    await ensureCbReady()
    const auth = getCbAuth() as CbAuthCaptcha | null
    if (!auth?.createCaptchaData) throw new Error('captcha unavailable')
    const r = await auth.createCaptchaData({ state: 'feedback' })
    if (!r?.data || !r?.token) throw new Error('captcha empty')
    captchaChallengeToken = r.token
    captcha.imageData = r.data
    captcha.input = ''
  } catch {
    toast(t('settings.captchaWrong'), false)
  } finally {
    captcha.busy = false
  }
}

/** 验证图形码 → 拿 captcha_token → 带 token 重交反馈 */
async function submitCaptchaAndRetry(): Promise<void> {
  if (!canSendFeedback.value || captcha.busy) return
  const key = captcha.input.trim()
  if (!key) return
  captcha.busy = true
  feedbackSending.value = true
  try {
    await ensureCbReady()
    const auth = getCbAuth() as CbAuthCaptcha | null
    if (!auth?.verifyCaptchaData) throw new Error('captcha unavailable')
    const res = await auth.verifyCaptchaData({ token: captchaChallengeToken, key })
    const verified = res?.data?.captcha_token || res?.captcha_token
    if (!verified) throw new Error('verify failed')
    captchaVerifiedToken = verified
    captcha.visible = false
    await submitFeedback()
  } catch {
    toast(t('settings.captchaWrong'), false)
    captcha.input = ''
    captcha.busy = false
    await refreshCaptcha()
  } finally {
    captcha.busy = false
    feedbackSending.value = false
  }
}

async function copyFeedbackEmail() {
  try {
    await navigator.clipboard.writeText(FEEDBACK_EMAIL)
    toast(t('settings.emailCopied'), true)
  } catch {
    // clipboard API 不可用（旧浏览器/非安全上下文）：提示手动选中复制
    toast(t('settings.copyEmailFailed'), false)
  }
}

function openFeedbackMail() {
  window.open('mailto:' + FEEDBACK_EMAIL + '?subject=' + encodeURIComponent(refundId.value ? t('settings.refundDraft', { id: refundId.value }).split('\n')[0] : t('settings.feedbackSubject')), '_blank')
}

async function submitFeedback() {
  if (!canSendFeedback.value) return
  feedbackSending.value = true
  try {
    // PoW 无感解答（预解过则零等待）；有效 PoW 服务端直接放行
    const pow = await ensurePowSolution()
    const payload: Record<string, unknown> = {
      message: feedbackText.value.trim(),
      contact: feedbackContact.value.trim(),
      locale: locale.value,
      appVersion: APP_VERSION,
      captcha_token: captchaVerifiedToken,
      website: feedbackHoneypot.value,
    }
    if (pow) payload.pow = pow
    // 反馈接口 = CloudBase HTTP 云函数 send-feedback（Supabase 退役 P3-a 删除了原 Edge Function 分支）
    if (!getCbFnBase()) { toast(t('settings.feedbackFailed'), false); return }
    // 服务端成功回 {ok:true}（honeypot 也回 ok——对机器人保持静默）；失败回 {error:'...'}。
    // 非 2xx 时 invokeCbFunction 仍读 body，所以错误码在 data.error 里。
    // 登录时带上令牌，服务端据此记下账号，才能站内回信；拿不到就按未登录提交
    const token = auth.isLoggedIn ? await getApiToken().catch(() => null) : null
    const shots = token ? images.value.length : 0
    if (shots) payload.images = images.value.map((s) => s.slice(s.indexOf(',') + 1))
    // 带图时上传慢，默认 15 秒不够
    const post = () => {
      if (!shots) return invokeCbFunction('send-feedback', payload, undefined, { token })
      const ctl = new AbortController()
      const timer = setTimeout(() => ctl.abort(), 60_000)
      return invokeCbFunction('send-feedback', payload, ctl.signal, { token }).finally(() => clearTimeout(timer))
    }
    let r = await post()
    let d = (r.data || {}) as { error?: string; ok?: boolean; pow?: PowChallenge; canReply?: boolean; images?: number }
    // PoW 失效（过期/重放）且服务端附新挑战 → 自动重解重交一次（仍无感）
    if (d.error === 'pow_required' && d.pow) {
      const retried = await solvePowChallenge(d.pow)
      if (retried) {
        payload.pow = retried
        r = await post()
        d = (r.data || {}) as typeof d
      }
    }
    // 图形人机验证兜底（PoW 失败/缺失时）：弹验证码，验证后带 captcha_token 重交
    if (d.error === 'captcha_required' && !captcha.visible) {
      feedbackSending.value = false
      await startCaptcha()
      return
    }
    const ok = !r.error || d.ok === true
    const errCode = d.error || ''
    if (!ok) {
      toast(t(FEEDBACK_ERROR_KEYS[errCode] || 'settings.feedbackFailed'), false)
      return
    }
    // 文字已收到，不能让用户以为截图也到了
    if (images.value.length && d.images !== images.value.length) toast(t('settings.feedbackShotLost'), false)
    else toast(t(refundId.value ? 'settings.refundSent' : d.canReply ? 'settings.feedbackSentReply' : 'settings.feedbackSent'), true)
    feedbackText.value = ''
    feedbackContact.value = ''
    uiStore.overlays.feedback = false
  } catch {
    toast(t('settings.feedbackFailed'), false)
  } finally {
    feedbackSending.value = false
  }
}
</script>

<style scoped>
.sp-feedback-hint {
  margin: 0 0 12px;
  font-size: var(--fs-sm);
  line-height: 1.6;
  color: var(--text-secondary);
}
.sp-feedback-text {
  display: block;
  min-height: 120px;
  line-height: 1.6;
}
.sp-feedback-meta {
  margin: 4px 2px 10px;
  text-align: right;
  font-size: var(--fs-2xs);
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}
.sp-feedback-shots {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  margin-bottom: 14px;
}
.sp-feedback-shot { position: relative; width: 64px; height: 64px; }
.sp-feedback-shot img {
  display: block;
  width: 100%;
  height: 100%;
  object-fit: cover;
  border: 1px solid var(--border);
  border-radius: var(--radius-sm);
}
.sp-feedback-shot button {
  position: absolute;
  top: -6px;
  right: -6px;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 1px solid var(--border);
  border-radius: 50%;
  background: var(--surface);
  color: var(--text-secondary);
  cursor: pointer;
}
.sp-feedback-shot button :deep(svg) { width: 12px; height: 12px; }
.sp-feedback-shot-hint { font-size: var(--fs-xs); color: var(--text-muted); }
.sp-feedback-short { color: var(--danger); }
/* 机器人陷阱：移出可视区，不用 display:none（部分机器人会跳过） */
.sp-feedback-hp {
  position: absolute;
  left: -9999px;
  width: 1px;
  height: 1px;
  opacity: 0;
  pointer-events: none;
}
.sp-feedback-captcha { margin-top: 14px; }
.sp-feedback-captcha-label {
  margin-bottom: 6px;
  font-size: var(--fs-xs);
  color: var(--text-secondary);
}
.sp-feedback-captcha-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.sp-feedback-captcha-img {
  height: 38px;
  border-radius: var(--radius-sm);
  cursor: pointer;
}
.sp-feedback-captcha-input { flex: 1; min-width: 0; }
.sp-feedback-foot {
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
}
.sp-feedback-foot .btn-primary { margin-left: auto; }
.sp-feedback-mail {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  font-size: var(--fs-xs);
  color: var(--text-muted);
}
.sp-feedback-link {
  padding: 0;
  border: none;
  background: none;
  font: inherit;
  font-size: var(--fs-xs);
  color: var(--accent);
  cursor: pointer;
}
.sp-feedback-link:hover { text-decoration: underline; }
.sp-feedback-copy {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  border-radius: var(--radius-sm);
  background: none;
  color: var(--text-muted);
  cursor: pointer;
}
.sp-feedback-copy:hover { color: var(--text); background: var(--surface-hover); }
.sp-feedback-copy :deep(svg) { display: block; width: 14px; height: 14px; }
</style>
