<template>
  <div class="modal-mask open" role="dialog" aria-modal="true" :aria-label="secret ? t('importGuide.secret.title') : heading" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <ImportSecretStep v-if="secret" :req="secret" />
    <div v-else-if="view && req" class="modal modal-sm" data-testid="lv-import-preview">
      <div class="modal-body ip-body">
        <h3 class="ip-title">{{ heading }}</h3>
        <p v-if="req.offline" class="ip-warn" role="alert">{{ t('importGuide.preview.offline') }}</p>
        <p v-if="req.changed" class="ip-warn" role="alert">{{ t('importGuide.preview.changed') }}</p>
        <p v-if="req.purgeUnchecked" class="ip-warn">{{ t('importGuide.preview.purgeUnchecked') }}</p>
        <p v-if="req.note" class="ip-line">{{ req.note }}</p>
        <p v-for="line in req.secretLines" :key="line" class="ip-warn">{{ line }}</p>

        <fieldset v-if="req.folders" class="ip-folders">
          <legend>{{ t('importGuide.preview.folders') }}</legend>
          <label><input v-model="mode" type="radio" value="folders" /> {{ t('importGuide.preview.byFolder') }}</label>
          <label><input v-model="mode" type="radio" value="flat" /> {{ t('importGuide.preview.flat') }}</label>
          <p class="ip-sub">{{ listNames(req.folders) }}</p>
          <template v-if="req.subfolders && mode === 'folders'">
            <label class="ip-check"><input v-model="subTags" type="checkbox" data-testid="lv-import-subtags" /> {{ t('importGuide.preview.subTags', { n: req.subfolders.length }) }}</label>
            <p class="ip-sub">{{ subTags ? listNames(req.subfolders) : t('importGuide.preview.subMerged') }}</p>
          </template>
        </fieldset>

        <p class="ip-line ip-add">
          <strong>{{ t('importGuide.preview.add') }}</strong>
          <span>{{ addText }}</span>
        </p>

        <div v-if="view.restorable.length" class="ip-restore">
          <p class="ip-line">{{ t('importGuide.preview.restorable') }}</p>
          <label class="ip-check">
            <input type="checkbox" :checked="picked.size === view.restorable.length" data-testid="lv-import-restore-all" @change="toggleAll" />
            {{ t('importGuide.preview.restoreAll', { n: view.restorable.length }) }}
          </label>
          <details>
            <summary class="ip-sub">{{ view.restorable.slice(0, 3).map(r => r.title).join(t('msg.listSeparator')) }}</summary>
            <label v-for="r in view.restorable.slice(0, LIMIT)" :key="r.table + r.id" class="ip-check">
              <input type="checkbox" :checked="picked.has(r.table + ':' + r.id)" @change="toggle(r.table + ':' + r.id)" />
              {{ r.title }}
            </label>
          </details>
        </div>

        <details v-for="s in sections" :key="s.label" class="ip-section">
          <summary>{{ s.label }}</summary>
          <ul>
            <li v-for="(row, i) in s.rows.slice(0, LIMIT)" :key="i">
              {{ row.title }}<span v-if="row.detail" class="ip-sub ip-url">{{ row.detail }}</span>
            </li>
            <li v-if="s.rows.length > LIMIT" class="ip-sub">{{ t('importGuide.preview.more', { n: s.rows.length - LIMIT }) }}</li>
          </ul>
        </details>

        <p v-for="line in notices" :key="line" class="ip-line">{{ line }}</p>
      </div>
      <div class="modal-foot ip-foot">
        <button v-if="!hasWork" class="btn btn-primary" data-testid="lv-import-ok" @click="cancel">{{ t('importGuide.preview.ok') }}</button>
        <template v-else>
          <button class="btn btn-secondary" data-testid="lv-import-cancel" @click="cancel">{{ t('common.cancel') }}</button>
          <button :class="['btn', req.offline ? 'btn-secondary' : 'btn-primary']" data-testid="lv-import-confirm" @click="confirm">
            {{ req.offline ? t('importGuide.preview.anyway') : total ? t('importGuide.preview.confirm', { n: total }) : t('importGuide.preview.confirmPlain') }}
          </button>
          <button v-if="req.offline" class="btn btn-primary" data-testid="lv-import-retry" @click="retry">{{ t('importGuide.preview.retry') }}</button>
        </template>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import { previewRequest, secretRequest, type FolderMode } from '../../stores/importPreview.js'
import ImportSecretStep from './ImportSecretStep.vue'
import type { ImportPreview } from '../../composables/domain/importPreview.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'
import { t } from '../../i18n/index.js'

const LIMIT = 50
const req = computed(() => previewRequest.value)
const secret = computed(() => secretRequest.value)
const mode = ref<'folders' | 'flat'>('folders')
const subTags = ref(true)
const folderMode = computed<FolderMode>(() =>
  mode.value === 'folders' && req.value?.subfolders && !subTags.value ? 'merged' : mode.value)
const listNames = (names: string[]) => names.slice(0, 6).join(t('msg.listSeparator')) + (names.length > 6 ? '…' : '')
const picked = ref(new Set<string>())
// 不用 computed：清单要停在用户看到的样子，确认时由导入流程核对有没有变
const view = shallowRef<ImportPreview | null>(null)
const refresh = () => { view.value = req.value ? req.value.describe(folderMode.value) : null }
watch(req, () => {
  mode.value = 'folders'
  subTags.value = true
  picked.value = new Set()
  refresh()
  if (req.value) void nextTick(() => document.querySelector<HTMLElement>('[data-testid="lv-import-cancel"], [data-testid="lv-import-ok"]')?.focus())
}, { immediate: true })
watch(folderMode, refresh)

const heading = computed(() => t('importGuide.preview.title', { name: req.value?.title ?? '' }))

const addText = computed(() => {
  const a = view.value!.add
  const parts = [
    a.bookmarks ? t('importGuide.preview.bookmarks', { n: a.bookmarks }) : '',
    a.groups ? t('importGuide.preview.groups', { n: a.groups }) : '',
    a.categories ? t('importGuide.preview.categories', { n: a.categories }) : '',
    a.attributes ? t('importGuide.preview.attributes', { n: a.attributes }) : '',
  ].filter(Boolean)
  return parts.join(' · ') || t('importGuide.preview.nothingNew')
})

const sections = computed(() => {
  const v = view.value!
  const existingLabel = t('importGuide.preview.existing', { n: v.existing.length })
    + (v.differing ? ` · ${t('importGuide.preview.differing', { n: v.differing })}` : '')
  return [
    { label: t('importGuide.preview.replaced', { n: v.replaced.length }), rows: v.replaced },
    { label: t('importGuide.preview.trashed', { n: v.trashed.length }), rows: v.trashed },
    { label: existingLabel, rows: v.existing },
    { label: t('importGuide.preview.duplicate', { n: v.duplicate.length }), rows: v.duplicate },
    { label: t('importGuide.preview.incomplete', { n: v.incomplete.length }), rows: v.incomplete },
  ].filter(s => s.rows.length)
})

const notices = computed(() => {
  const v = view.value!
  return [
    v.renewed ? t('importGuide.preview.renewed', { n: v.renewed }) : '',
    v.damaged ? t('importGuide.preview.damaged', { n: v.damaged }) : '',
    v.truncated ? t('importGuide.preview.truncated', { n: v.truncated }) : '',
    v.orphaned ? t('importGuide.preview.orphaned', { n: v.orphaned }) : '',
    v.unpublished ? t('importGuide.preview.unpublished', { n: v.unpublished }) : '',
    v.restoresE2E ? t('importGuide.preview.e2e') : '',
    v.restoresVault ? t('importGuide.preview.vault') : '',
  ].filter(Boolean)
})

const total = computed(() => (view.value?.importCount ?? 0) + picked.value.size)
const hasWork = computed(() => {
  const v = view.value!
  return v.importCount > 0 || v.restorable.length > 0 || v.restoresE2E || v.restoresVault
})

function toggle(key: string) {
  const next = new Set(picked.value)
  if (!next.delete(key)) next.add(key)
  picked.value = next
}
function toggleAll() {
  const all = view.value!.restorable.map(r => `${r.table}:${r.id}`)
  picked.value = new Set(picked.value.size === all.length ? [] : all)
}

function retry() { req.value?.resolve({ folderMode: folderMode.value, restore: [], signature: '', retry: true }) }
function cancel() { secret.value?.resolve('cancel'); req.value?.resolve(null) }
function confirm() {
  const v = view.value!
  req.value?.resolve({
    folderMode: folderMode.value,
    restore: v.restorable.filter(r => picked.value.has(`${r.table}:${r.id}`)).map(r => ({ table: r.table, id: r.id })),
    signature: v.signature,
  })
}

// 捕获阶段接管 Esc，避免同时关掉底下的弹窗
function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape') { e.preventDefault(); e.stopImmediatePropagation(); cancel() }
}
onMounted(() => document.addEventListener('keydown', onKeydown, { capture: true }))
onUnmounted(() => document.removeEventListener('keydown', onKeydown, { capture: true }))
const { onMaskMouseDown, onMaskClick } = useMaskClose(cancel)
</script>

<style scoped>
.ip-body { max-height: 65vh; overflow-y: auto; font-size: var(--fs-sm); color: var(--text); line-height: 1.6; }
.ip-title { margin: 0 0 12px; font-size: var(--fs-base); overflow-wrap: anywhere; }
.ip-line { margin: 8px 0; }
.ip-add { display: flex; gap: 8px; flex-wrap: wrap; }
.ip-warn { margin: 8px 0; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; }
.ip-sub { color: var(--text-secondary); font-size: var(--fs-xs); overflow-wrap: anywhere; }
.ip-folders { margin: 8px 0; padding: 8px 12px; border: 1px solid var(--border); border-radius: 8px; }
.ip-folders label:not(.ip-check) { display: inline-flex; gap: 6px; margin-right: 16px; }
.ip-folders .ip-sub { margin: 4px 0; }
.ip-check { display: flex; gap: 8px; align-items: baseline; overflow-wrap: anywhere; }
.ip-section, .ip-restore { margin: 8px 0; }
.ip-section summary { cursor: pointer; }
.ip-section ul { margin: 6px 0 0; padding-left: 18px; }
.ip-section li { overflow-wrap: anywhere; }
.ip-url { margin-left: 8px; }
.ip-foot { justify-content: flex-end; }
</style>
