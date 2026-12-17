<template>
  <dialog ref="dialog" class="ext-reader" aria-labelledby="ext-reader-title" @close="extPanel.readerBookmarkId = null">
    <h2 id="ext-reader-title">{{ bookmark?.title || t('extPanel.readerTitle') }}</h2>
    <p v-if="notes">{{ notes }}</p>
    <p v-if="article?.description"><strong>{{ t('extPanel.readerSummary') }}</strong> {{ article.description }}</p>
    <p v-if="error" role="status">{{ error }}</p>
    <pre v-if="article?.markdown">{{ article.markdown }}</pre>
    <div class="ext-reader-actions">
      <button v-if="!article?.success" type="button" class="btn btn-outline" :disabled="loading || !url" @click="load">
        {{ t(loading ? 'extPanel.readerLoading' : 'extPanel.readerFetch') }}
      </button>
      <a v-if="url" :href="url" target="_blank" rel="noopener noreferrer" class="btn btn-outline">
        {{ t('extPanel.readerOpenOriginal') }}
      </a>
      <button type="button" class="btn btn-ghost" @click="close">{{ t('common.cancel') }}</button>
    </div>
  </dialog>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useExtPanelStore } from '../../stores/extPanel.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useAuthStore } from '../../stores/auth.js'
import { useI18n } from '../../i18n/index.js'
import { credentialOrigin, safeHttpUrl } from '../../lib/extPanel.js'
import { notesSnippet } from '../../lib/siteRecall.js'
import { fetchPageContentViaJina, type JinaReadResult } from '../../lib/ai/jinaReader.js'

const { t } = useI18n()
const extPanel = useExtPanelStore()
const data = useDataStore()
const ui = useUIStore()
const auth = useAuthStore()
const dialog = ref<HTMLDialogElement | null>(null)
const article = ref<JinaReadResult>()
const loading = ref(false)
const error = ref('')
const bookmark = computed(() => extPanel.readerBookmarkId ? data.bookmarkMap[extPanel.readerBookmarkId] : null)
const url = computed(() => {
  const value = bookmark.value?.url || ''
  return credentialOrigin(value) ? safeHttpUrl(value, 8192) : ''
})
const notes = computed(() => notesSnippet(bookmark.value?.notes, 12000))
let controller: AbortController | null = null

function close() {
  if (dialog.value?.close) dialog.value.close()
  else extPanel.readerBookmarkId = null
}

onMounted(() => dialog.value?.showModal?.())
onUnmounted(() => controller?.abort())
watch(() => [auth.user?.id, ui.curSpace, ui.shareMode, bookmark.value?.id, url.value], () => {
  extPanel.readerBookmarkId = null
  controller?.abort()
}, { flush: 'sync' })

async function load() {
  if (!url.value || loading.value) return
  const request = new AbortController()
  controller = request
  loading.value = true
  error.value = ''
  try {
    const result = await fetchPageContentViaJina(url.value, { signal: request.signal, maxChars: 24000 })
    if (request.signal.aborted) return
    article.value = result
    if (!result.success) error.value = result.error || t('extPanel.readerFailed')
  } catch {
    if (!request.signal.aborted) error.value = t('extPanel.readerFailed')
  } finally {
    if (!request.signal.aborted) loading.value = false
  }
}
</script>

<style scoped>
.ext-reader {
  width: min(36rem, calc(100% - 24px));
  max-height: calc(100% - 24px);
  padding: 16px;
  color: var(--text);
  background: var(--bg-card);
  border: 1px solid var(--border);
  border-radius: var(--radius-lg);
  overflow-wrap: anywhere;
}
.ext-reader h2 { font-size: var(--fs-lg); }
.ext-reader pre { white-space: pre-wrap; font: inherit; }
.ext-reader-actions { display: flex; flex-wrap: wrap; gap: 6px; }
</style>
