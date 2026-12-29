<template>
  <!-- 重复书签清理：预览 → 勾选 → 确认 → 可撤回。合并规则见 lib/ai/mergeBookmarks.ts -->
  <Teleport to="body">
    <div class="modal-mask open dedup-mask" role="dialog" aria-modal="true" :aria-label="t('settings.dedup')" data-testid="lv-dedup-panel" @mousedown="onMaskMouseDown" @click="onMaskClick">
      <div class="modal modal-md">
        <div class="modal-head">
          <span class="modal-title">{{ t('settings.dedup') }}</span>
          <button ref="closeBtn" type="button" class="modal-close" :aria-label="t('common.close')" @click="emit('close')" v-html="I.close"></button>
        </div>
        <div v-if="groups.length" class="trash-batch">
          <label class="trash-batch-all">
            <input type="checkbox" :checked="count === total" .indeterminate="count > 0 && count < total" @change="toggleAll" />
            <span>{{ t('batch.selectAll') }}</span>
          </label>
          <span class="trash-batch-count">{{ tN('settings.dedupFound', total, { groups: groups.length }) }}</span>
        </div>
        <div class="modal-body trash-body dedup-body">
          <p class="dedup-hint">{{ t('settings.dedupHint') }}</p>
          <div v-if="ready && !groups.length" class="trash-empty">{{ t('settings.dedupEmpty') }}</div>
          <section v-for="g in groups" :key="g.key" class="dedup-group" data-testid="lv-dedup-group">
            <div v-for="b in g.items" :key="b.id" class="dedup-row" :class="{ 'is-keep': b.id === keepOf(g).id, 'is-off': isOff(g, b) }">
              <span v-if="b.id === keepOf(g).id" class="dedup-badge">{{ t('settings.dedupKeep') }}</span>
              <input v-else type="checkbox" class="trash-item-check" :checked="!isOff(g, b)" :aria-label="t('settings.dedupMergeItem', { name: nameOf(b) })" @change="toggle(b.id)" />
              <div class="dedup-info">
                <div class="dedup-title">{{ nameOf(b) }}</div>
                <div class="dedup-url">{{ b.url }}</div>
                <div class="dedup-meta">{{ metaOf(b) }}</div>
              </div>
              <button v-if="b.id !== keepOf(g).id" type="button" class="btn btn-ghost btn-xs" @click="keep[g.key] = b.id">{{ t('settings.dedupKeepThis') }}</button>
            </div>
            <div v-if="addedOf(g)" class="dedup-added">{{ t('settings.dedupAdds', { fields: addedOf(g) }) }}</div>
            <div v-if="newUrlOf(g)" class="dedup-added">{{ t('settings.dedupNewUrl', { url: newUrlOf(g) }) }}</div>
          </section>
          <details v-if="nested.length" class="dedup-nested" :open="!groups.length" data-testid="lv-dedup-nested">
            <summary>{{ tN('settings.dedupNested', nested.length) }}</summary>
            <p class="dedup-hint">{{ t('settings.dedupNestedHint') }}</p>
            <ul v-for="list in nested" :key="list[0].id">
              <li v-for="b in list" :key="b.id">{{ nameOf(b) }}<span class="dedup-url"> · {{ placeOf(b) }}</span></li>
            </ul>
          </details>
        </div>
        <div v-if="groups.length || canUndo" class="modal-foot">
          <button v-if="canUndo" type="button" class="btn btn-secondary" data-testid="lv-dedup-undo" @click="undo()">{{ tN('settings.dedupUndo', lastCleanup!.count) }}</button>
          <button v-if="groups.length" type="button" class="btn btn-primary" data-testid="lv-dedup-run" :disabled="!count" @click="run">{{ tN('settings.dedupRun', count) }}</button>
        </div>
      </div>
    </div>
  </Teleport>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { I } from '../../config/icons.js'
import type { Bookmark } from '../../types.js'
import { useDataStore } from '../../stores/data.js'
import { useAppStore } from '../../stores/app.js'
import { useUIStore } from '../../stores/ui.js'
import { useToastStore } from '../../stores/toast.js'
import { toast, toastWithUndo, showConfirm } from '../../lib/toast.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'
import { preparePasswordCompare, previewMerge, revertNote } from '../../lib/ai/mergeBookmarks.js'
import { findNestedDuplicates } from '../../lib/ai/localClustering.js'
import { useE2EStore } from '../../stores/e2e.js'
import { lastCleanup, listDuplicateGroups, runCleanup, undoCleanup, type DedupGroup, type MergeChoice } from '../../lib/ai/dedupCleanup.js'
import { t, tN } from '../../i18n/index.js'

const emit = defineEmits<{ close: [] }>()
const { onMaskMouseDown, onMaskClick } = useMaskClose(() => emit('close'))
const ds = useDataStore()
const app = useAppStore()
const ui = useUIStore()

// 加密的密码要先解开认一遍才比得出来；期间书签或解锁状态变了就重来
const ready = ref(0)
watch([() => ds.bookmarks.map(b => b.password), () => useE2EStore().cryptoKey], async () => {
  await preparePasswordCompare(ds.bookmarks)
  ready.value++
}, { immediate: true })
const groups = computed(() => (ready.value ? listDuplicateGroups(ds.bookmarks) : []))
const nested = computed(() => (ready.value ? findNestedDuplicates(ds.bookmarks) : []))
/** 用户改选的保留项（组 → 书签 id）与取消勾选的书签 */
const keep = reactive<Record<string, string>>({})
const off = ref(new Set<string>())

const keepOf = (g: DedupGroup): Bookmark => {
  const id = keep[g.key] ?? g.suggested
  return g.items.find(b => b.id === id) ?? g.items[0]
}
const isOff = (g: DedupGroup, b: Bookmark) => b.id !== keepOf(g).id && off.value.has(b.id)
const choiceOf = (g: DedupGroup): MergeChoice => {
  const main = keepOf(g)
  return { keep: main, keepUrl: !!keep[g.key], remove: g.items.filter(b => b.id !== main.id && !off.value.has(b.id)) }
}
const choices = computed(() => groups.value.map(choiceOf).filter(c => c.remove.length))
const count = computed(() => choices.value.reduce((n, c) => n + c.remove.length, 0))
const total = computed(() => groups.value.reduce((n, g) => n + g.items.length - 1, 0))

function toggle(id: string) {
  if (!off.value.delete(id)) off.value.add(id)
}
function toggleAll() {
  off.value = count.value === total.value ? new Set(groups.value.flatMap(g => g.items.map(b => b.id))) : new Set()
}

const nameOf = (b: Bookmark) => b.title || b.url
function metaOf(b: Bookmark): string {
  return [
    ds.categories.find(c => c.id === b.categoryId && !c.deletedAt)?.name || t('cat.uncategorized'),
    b.username && t('settings.dedupAccount', { name: b.username }),
    b.password && t('settings.dedupHasPassword'),
    b.notes?.trim() && t('settings.dedupNotes', { text: b.notes.trim().replace(/\s+/g, ' ').slice(0, 40) }),
    b.useCount && tN('settings.dedupUsed', b.useCount),
  ].filter(Boolean).join(' · ')
}
const FIELD_LABELS = computed((): Record<string, string> => ({
  username: t('settings.dedupFieldUsername'), password: t('settings.dedupFieldPassword'), notes: t('settings.dedupFieldNotes'),
  attributes: t('settings.dedupFieldTags'), pinnedAt: t('settings.dedupFieldPin'), icon: t('settings.dedupFieldIcon'),
  categoryId: t('settings.dedupFieldCategory'),
}))
/** 保留的那条会补上什么 */
function addedOf(g: DedupGroup): string {
  const c = choiceOf(g)
  return previewMerge(c.keep, c.remove).fields.map(f => FIELD_LABELS.value[f]).filter(Boolean).join(t('settings.dedupFieldSep'))
}
/** 保留的那条会换成的网址；不换返回空 */
function newUrlOf(g: DedupGroup): string {
  const c = choiceOf(g)
  const { url } = previewMerge(c.keep, c.remove, c.keepUrl)
  return url === c.keep.url ? '' : url
}
const placeOf = (b: Bookmark) => (b.parentId && ds.bookmarkMap[b.parentId]
  ? t('settings.dedupUnder', { name: nameOf(ds.bookmarkMap[b.parentId]) })
  : t('settings.dedupTop'))

const canUndo = computed(() => lastCleanup.value?.space === ui.curSpace)

async function run() {
  // 确认的是屏幕上这一份；等待期间书签被别处改动，合并时会逐条复核
  const picked = choices.value
  if (!await showConfirm(tN('settings.dedupConfirm', count.value, { groups: picked.length }))) return
  const { merged, skipped } = runCleanup(ds, picked)
  const note = skipped ? tN('settings.dedupSkipped', skipped) : ''
  if (!merged) { toast(note, false); return }
  app.save()
  const done = lastCleanup.value
  toastWithUndo(tN('settings.dedupDone', merged) + note, () => undo(done))
}

async function undo(which = lastCleanup.value) {
  const done = await undoCleanup(which)
  if (done === undefined) return
  if (!done) { toast(revertNote(done), false); return }
  app.save()
  toast(tN('settings.dedupUndone', done.restored) + revertNote(done))
}

// 面板叠在设置上面：Esc 与手机返回键只关这一层
const closeBtn = ref<HTMLButtonElement | null>(null)
const opener = document.activeElement as HTMLElement | null
function onKey(e: KeyboardEvent) {
  const top = useToastStore()
  if (e.key !== 'Escape' || top.confirmOpen || top.choiceOpen) return
  e.stopImmediatePropagation()
  emit('close')
}
function onBack(e: PopStateEvent) {
  e.stopImmediatePropagation()
  emit('close')
}
onMounted(() => {
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('popstate', onBack, true)
  closeBtn.value?.focus()
})
onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKey, true)
  window.removeEventListener('popstate', onBack, true)
  opener?.focus?.()
})
</script>

<style scoped>
/* 在设置之上、确认框之下：Teleport 到 body 末尾，同层会盖住确认框 */
.dedup-mask{z-index:calc(var(--z-modal) - 1)}
.dedup-body{max-height:60vh}
.dedup-hint{margin:0 0 12px;font-size:var(--fs-xs);line-height:1.6;color:var(--text-muted)}
.dedup-group{border:1px solid var(--border-light);border-radius:var(--radius-md);padding:4px 10px;margin-bottom:10px;content-visibility:auto;contain-intrinsic-size:auto 130px}
.dedup-row{display:flex;align-items:center;gap:10px;padding:8px 0}
.dedup-row + .dedup-row{border-top:1px solid var(--border-light)}
.dedup-row .trash-item-check{margin-right:14px}
.dedup-row.is-off{opacity:.55}
.dedup-badge{flex-shrink:0;min-width:30px;font-size:var(--fs-2xs);font-weight:600;color:var(--accent);white-space:nowrap}
.dedup-info{flex:1;min-width:0}
.dedup-title{font-size:var(--fs-sm);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dedup-url,.dedup-meta{font-size:var(--fs-2xs);color:var(--text-muted);overflow-wrap:anywhere}
.dedup-added{font-size:var(--fs-2xs);color:var(--text-secondary);padding:6px 0;border-top:1px dashed var(--border-light)}
.dedup-nested{font-size:var(--fs-sm);color:var(--text-secondary)}
.dedup-nested summary{cursor:pointer;padding:6px 0}
.dedup-nested .dedup-hint{margin:0 0 8px}
.dedup-nested ul{margin:0 0 8px;padding:6px 10px 6px 26px;border:1px solid var(--border-light);border-radius:var(--radius-md);overflow-wrap:anywhere}
</style>
