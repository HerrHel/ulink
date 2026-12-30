<template>
  <div class="sp-card" data-testid="lv-api-tokens">
    <div class="sp-card-head">{{ t('apiTokens.title') }}</div>

    <div class="sp-card-row">
      <div class="sp-row-meta">
        <span class="sp-row-desc">{{ t('apiTokens.intro') }}</span>
        <span v-if="endpoint && entitled" class="sp-row-desc">
          {{ t('apiTokens.endpoint') }} <code class="sp-api-code" data-testid="lv-api-endpoint">{{ endpoint }}/mcp</code>
        </span>
      </div>
    </div>

    <!-- 未开通：说明是 PRO 权益并给出升级入口，不展示创建入口 -->
    <div v-if="!entitled" class="sp-card-row" data-testid="lv-api-not-entitled">
      <div class="sp-row-meta">
        <span class="sp-row-desc">{{ t('apiTokens.proOnly') }}</span>
      </div>
      <div class="sp-row-ctrl">
        <button type="button" class="btn btn-secondary btn-sm" data-testid="lv-api-upgrade" @click="emit('upgrade')">{{ t('purchase.upgrade') }}</button>
      </div>
    </div>

    <template v-else>
      <!-- 刚创建的令牌：只显示这一次 -->
      <div v-if="fresh" class="sp-card-row sp-api-fresh" data-testid="lv-api-fresh">
        <div class="sp-row-meta">
          <span class="sp-row-title">{{ t('apiTokens.freshTitle') }}</span>
          <code class="sp-api-code sp-api-token" data-testid="lv-api-fresh-token">{{ fresh }}</code>
          <span class="sp-row-desc">{{ t('apiTokens.freshHint') }}</span>
        </div>
        <div class="sp-row-ctrl">
          <button class="btn btn-primary btn-sm" data-testid="lv-api-copy" @click="onCopy">{{ t('apiTokens.copy') }}</button>
          <button class="btn btn-secondary btn-sm" data-testid="lv-api-fresh-done" @click="fresh = ''">{{ t('apiTokens.done') }}</button>
        </div>
      </div>
      <!-- 接入：令牌只在此刻可见，配置也只能在此刻生成 -->
      <div v-if="fresh && endpoint" class="sp-card-row sp-api-connect-row" data-testid="lv-api-connect">
        <div class="sp-row-meta">
          <span class="sp-row-title">{{ t('apiTokens.connectTitle') }}</span>
          <span class="sp-row-desc" data-testid="lv-api-connect-hint">{{ connectHint }}</span>
          <span v-if="probe" class="sp-row-desc" role="status" data-testid="lv-api-probe-result">{{ probe }}</span>
        </div>
        <div class="sp-row-ctrl sp-api-connect">
          <select v-model="client" class="form-input sp-api-days" data-testid="lv-api-client" :aria-label="t('apiTokens.connectTitle')">
            <option value="claude-code">Claude Code</option>
            <option value="claude-app">{{ t('apiTokens.clientClaudeApp') }}</option>
            <option value="json">{{ t('apiTokens.clientJson') }}</option>
          </select>
          <button v-if="client !== 'claude-app'" class="btn btn-secondary btn-sm" data-testid="lv-api-copy-config" @click="onCopyConfig">{{ t('apiTokens.copyConfig') }}</button>
          <button v-if="probeable" class="btn btn-secondary btn-sm" data-testid="lv-api-probe" :disabled="probing" @click="onProbe">{{ probing ? t('apiTokens.probing') : t('apiTokens.probe') }}</button>
        </div>
      </div>

      <!-- 现有令牌 -->
      <div v-for="tk in api.tokens.value" :key="tk.id" class="sp-card-row" data-testid="lv-api-token-row">
        <div class="sp-row-meta">
          <span class="sp-row-title"><code class="sp-api-code">{{ tk.prefix }}…</code> {{ tk.label || t('apiTokens.unnamed') }}</span>
          <span class="sp-row-desc">
            {{ t(tk.scopes?.includes('kb:write') ? 'apiTokens.accessWrite' : 'apiTokens.accessRead') }} ·
            {{ t('apiTokens.expires', { date: fmt(tk.expires_at) }) }} ·
            {{ tk.last_used_at ? t('apiTokens.lastUsed', { date: fmt(tk.last_used_at) }) : t('apiTokens.neverUsed') }}
          </span>
        </div>
        <div class="sp-row-ctrl">
          <button class="btn btn-secondary btn-sm" data-testid="lv-api-revoke" :disabled="busy" @click="onRevoke(tk.id, tk.prefix)">{{ t('apiTokens.revoke') }}</button>
        </div>
      </div>
      <div v-if="api.loadError.value" class="sp-card-row">
        <span class="sp-row-desc">{{ t('apiTokens.loadFailed') }}</span>
      </div>

      <!-- 创建 -->
      <div class="sp-card-row">
        <div class="sp-row-ctrl sp-api-create">
          <input v-model="label" class="form-input sp-api-label" maxlength="40" data-testid="lv-api-label"
                 :placeholder="t('apiTokens.labelPlaceholder')" @keydown.enter.prevent="onCreate">
          <select v-model="access" class="form-input sp-api-days" data-testid="lv-api-access" :aria-label="t('apiTokens.access')">
            <option value="read">{{ t('apiTokens.accessRead') }}</option>
            <option value="write">{{ t('apiTokens.accessWrite') }}</option>
          </select>
          <select v-model.number="days" class="form-input sp-api-days" data-testid="lv-api-days" :aria-label="t('apiTokens.validity')">
            <option v-for="d in API_TOKEN_DAYS" :key="d" :value="d">{{ t('apiTokens.days', { n: d }) }}</option>
          </select>
          <button class="btn btn-primary btn-sm" data-testid="lv-api-create" :disabled="busy" @click="onCreate">{{ t('apiTokens.create') }}</button>
        </div>
      </div>
      <div class="sp-card-row">
        <span class="sp-row-desc" data-testid="lv-api-safety">{{ t(access === 'write' ? 'apiTokens.safetyWrite' : 'apiTokens.safety') }}</span>
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch, onMounted } from 'vue'
import { t } from '../../../i18n/index.js'
import { toast, showConfirm } from '../../../lib/toast.js'
import { copyToClipboard } from '../../../utils.js'
import { useEntitlement } from '../../../composables/domain/useEntitlement.js'
import { useApiTokens, kbApiBase, API_TOKEN_DAYS, clientConfig, canProbe, probeToken, type ApiClient } from '../../../composables/domain/useApiTokens.js'

const { features } = useEntitlement()
const api = useApiTokens()
const endpoint = kbApiBase()

const emit = defineEmits<{ upgrade: [] }>()
const entitled = computed(() => features.value?.['api.access'] === true || features.value?.['api.access'] === 1)
const label = ref('')
const days = ref<(typeof API_TOKEN_DAYS)[number]>(90)
/** 默认只读；写权限每次创建都要主动选 */
const access = ref<'read' | 'write'>('read')
const busy = ref(false)
/** 刚创建的明文令牌：只在本组件内存里、只显示一次，不落盘 */
const fresh = ref('')

const client = ref<ApiClient>('claude-code')
const probeable = canProbe(endpoint)
const probing = ref(false)
const probe = ref('')
const connectHint = computed(() => client.value === 'claude-code' ? t('apiTokens.hintClaudeCode')
  : client.value === 'claude-app' ? t('apiTokens.hintClaudeApp') : t('apiTokens.hintJson'))
watch(fresh, () => { probe.value = '' })

function fmt(iso: string): string {
  try { return new Date(iso).toLocaleDateString() } catch { return iso }
}

async function onCreate() {
  if (busy.value) return
  busy.value = true
  try {
    const r = await api.create(label.value, days.value, access.value === 'write')
    if (r.ok) {
      fresh.value = r.token
      label.value = ''
      access.value = 'read'
      return
    }
    const key = r.reason === 'too_many_tokens' ? 'apiTokens.tooMany'
      : r.reason === 'not_entitled' ? 'apiTokens.proOnly'
        : r.reason === 'banned' ? 'apiTokens.banned' : 'apiTokens.createFailed'
    toast(t(key, { n: r.max ?? '' }), false)
  } finally {
    busy.value = false
  }
}

async function onRevoke(id: string, prefix: string) {
  if (!(await showConfirm(t('apiTokens.revokeConfirm', { prefix }), true))) return
  busy.value = true
  try {
    toast(t((await api.revoke(id)) ? 'apiTokens.revoked' : 'apiTokens.revokeFailed'), true)
  } finally {
    busy.value = false
  }
}

function onCopy() {
  // copyToClipboard 自带成功 / 失败提示
  copyToClipboard(fresh.value, t('apiTokens.tokenLabel'))
}

function onCopyConfig() {
  copyToClipboard(clientConfig(client.value, endpoint, fresh.value), t('apiTokens.configLabel'))
}

async function onProbe() {
  const token = fresh.value
  if (probing.value || !token) return
  probing.value = true
  probe.value = ''
  try {
    const r = await probeToken(endpoint, token)
    if (fresh.value !== token) return
    probe.value = r.ok ? t('apiTokens.probeOk', { n: r.categories })
      : r.reason === 'invalid_token' ? t('apiTokens.probeInvalid')
        : r.reason === 'not_entitled' ? t('apiTokens.proOnly')
          : r.reason === 'quota' ? t('apiTokens.probeQuota') : t('apiTokens.probeFailed')
  } finally {
    probing.value = false
  }
}

onMounted(() => { if (entitled.value) void api.refresh() })
watch(entitled, (v) => { if (v) void api.refresh() })
</script>

<style scoped>
.sp-api-code { font-family: var(--font-mono, ui-monospace, monospace); font-size: 0.8rem; background: var(--bg-subtle, rgba(127,127,127,0.12)); padding: 1px 5px; border-radius: 4px; word-break: break-all; }
.sp-api-token { display: block; margin: 6px 0; user-select: all; }
.sp-api-create { display: flex; gap: 8px; flex-wrap: wrap; width: 100%; }
.sp-api-label { flex: 1 1 160px; min-width: 0; }
.sp-api-days { flex: 0 0 auto; width: auto; }
@media (max-width: 768px) { .sp-api-label { flex-basis: 100%; } }
.sp-api-connect-row { flex-wrap: wrap; }
.sp-api-connect-row > .sp-row-meta { flex: 1 1 220px; }
.sp-api-connect { display: flex; gap: 8px; flex-wrap: wrap; flex: 0 1 auto; min-width: 0; max-width: 100%; }
.sp-api-connect select { flex: 1 1 auto; min-width: 0; max-width: 100%; }
</style>
