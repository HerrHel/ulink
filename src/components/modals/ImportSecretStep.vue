<template>
  <form class="modal modal-sm" data-testid="lv-import-secret" @submit.prevent="submit">
    <div class="modal-body is">
      <h3 class="is-title">{{ t(req.kind === 'enable' ? 'importGuide.secret.enableTitle' : 'importGuide.secret.title') }}</h3>
      <p>{{ t(req.kind === 'enable' ? 'importGuide.secret.enableDesc' : 'importGuide.secret.desc') }}</p>
      <input
        ref="input" v-model="password" type="password" class="is-input" autocomplete="off"
        data-testid="lv-import-secret-input"
        :aria-label="t('importGuide.secret.placeholder')" :placeholder="t('importGuide.secret.placeholder')"
        @input="wrong = false"
      />
      <p v-if="wrong" class="is-error" role="alert">{{ t('importGuide.secret.wrong') }}</p>
    </div>
    <div class="modal-foot is-foot">
      <button type="button" class="btn btn-secondary" data-testid="lv-import-secret-cancel" @click="req.resolve('cancel')">{{ t('importGuide.secret.cancel') }}</button>
      <button type="button" class="btn btn-secondary" data-testid="lv-import-secret-skip" @click="req.resolve('skip')">{{ t('importGuide.secret.skip') }}</button>
      <button type="submit" class="btn btn-primary" data-testid="lv-import-secret-ok" :disabled="!password || busy">
        {{ t(req.kind === 'enable' ? 'importGuide.secret.enable' : 'importGuide.secret.next') }}
      </button>
    </div>
  </form>
</template>

<script setup lang="ts">
import { onMounted, ref } from 'vue'
import type { secretRequest } from '../../stores/importPreview.js'
import { t } from '../../i18n/index.js'

const props = defineProps<{ req: NonNullable<typeof secretRequest.value> }>()
const password = ref('')
const wrong = ref(false)
const busy = ref(false)
const input = ref<HTMLInputElement | null>(null)
onMounted(() => input.value?.focus())

async function submit() {
  if (!password.value || busy.value) return
  busy.value = true
  const ok = await props.req.verify(password.value).catch(() => false)
  busy.value = false
  if (ok) { password.value = ''; props.req.resolve('ok') }
  else { wrong.value = true; input.value?.select() }
}
</script>

<style scoped>
.is { font-size: var(--fs-sm); color: var(--text); line-height: 1.6; }
.is-title { margin: 0 0 8px; font-size: var(--fs-base); }
.is-input { width: 100%; box-sizing: border-box; margin-top: 8px; padding: 9px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--surface); color: var(--text); font: inherit; }
.is-error { margin: 6px 0 0; color: var(--danger); }
.is-foot { justify-content: flex-end; flex-wrap: wrap; }
</style>
