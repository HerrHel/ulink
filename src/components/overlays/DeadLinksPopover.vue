<template>
  <div class="modal-mask" role="dialog" aria-modal="true" :aria-label="t('deadlinks.title')" :class="{ open: visible }" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <div class="modal modal-md" @click.stop>
      <!-- 标签切换 + 操作栏 -->
      <div class="modal-head">
        <div class="popover-tabs">
          <button v-if="deadList.length" class="popover-tab" :class="{ active: tab === 'dead' }" @click="switchTab('dead')">
            {{ t('cards.deadLink') }} <span class="tab-count">{{ deadList.length }}</span>
          </button>
          <button v-if="blockedList.length" class="popover-tab" :class="{ active: tab === 'blocked' }" @click="switchTab('blocked')">
            {{ t('cards.gfwBlocked') }} <span class="tab-count tab-count-gfw">{{ blockedList.length }}</span>
          </button>
        </div>
        <div class="popover-actions">
          <button v-if="!selectMode" class="pop-action-btn" :class="{ 'pop-action-pro': !isPro }" data-testid="deadlinks-select" @click="enterSelectMode" :title="isPro ? t('ctx.multiSelect') : t('deadlinks.batchNeedsPro')" :aria-label="isPro ? t('ctx.multiSelect') : t('deadlinks.batchNeedsPro')">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M9 12l2 2 4-4"/></svg>
            <span v-if="!isPro">PRO</span>
          </button>
          <template v-else>
            <button class="pop-action-btn" @click="toggleSelectAll" :title="allSelected ? t('deadlinks.deselectAll') : t('batch.selectAll')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path v-if="allSelected" d="M9 12l2 2 4-4"/><path v-else d="M8 12h8"/></svg>
            </button>
            <button class="pop-action-btn pop-action-danger" :disabled="!selectedIds.size" @click="deleteSelected" :title="t('batch.deleteSelected')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            </button>
            <button class="pop-action-btn" :disabled="!selectedIds.size" @click="ignoreSelected" :title="t('deadlinks.markIgnored')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>
            </button>
            <button class="pop-action-btn" @click="exitSelectMode" :title="t('common.cancel')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
            </button>
          </template>
        </div>
        <button class="modal-close" @click="close" :aria-label="t('common.close')" v-html="I.close"></button>
      </div>
      <!-- 结果列表 -->
      <div class="modal-body dead-links-body">
        <div v-if="!currentList.length" class="popover-result popover-empty">
          {{ t('deadlinks.emptyLinks', { kind: tabKindLabel }) }}
        </div>
        <div v-for="b in currentList" :key="b.id" class="popover-result"
             :class="{ selected: selectedIds.has(b.id) }"
             @click="selectMode ? toggleSelect(b.id) : onSelect(b.id)">
          <!-- 多选复选框 -->
          <div v-if="selectMode" class="pr-checkbox" :class="{ checked: selectedIds.has(b.id) }">
            <svg v-if="selectedIds.has(b.id)" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round"><path d="M5 12l5 5L20 7"/></svg>
          </div>
          <img :src="favicon(b.url)" alt="" @error="onImgError">
          <div class="pr-info">
            <span class="pr-name">{{ displayText(b.title) || displayText(b.url) || t('cards.encryptedFieldLocked') }}</span>
            <span class="pr-url">{{ domain(b.url) }}</span>
          </div>
          <span v-if="tab === 'dead'" class="pr-badge dead">{{ t('cards.deadLink') }}</span>
          <span v-else class="pr-badge blocked">{{ t('cards.gfwBlocked') }}</span>
          <div v-if="!selectMode" class="pr-item-actions">
            <a
              class="pr-act-btn"
              :href="'https://web.archive.org/web/*/' + encodeURIComponent(b.url)"
              target="_blank"
              rel="noopener noreferrer"
              :title="t('deadlinks.wayback')"
              @click.stop
            >
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/>
              </svg>
            </a>
            <button
              class="pr-act-btn"
              :title="t('deadlinks.findAlternative')"
              @click.stop="onFindAlternative(b)"
            >
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 2v4M12 18v4M4.93 4.93l2.83 2.83M16.24 16.24l2.83 2.83M2 12h4M18 12h4M4.93 19.07l2.83-2.83M16.24 7.76l2.83-2.83"/>
              </svg>
            </button>
            <button
              class="pr-act-btn"
              :title="t('deadlinks.whitelist')" :aria-label="t('deadlinks.whitelist')"
              @click.stop="onWhitelist(b)"
            >
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>
              </svg>
            </button>
            <button class="pr-delete" @click.stop="onDelete(b.id)" :title="t('common.delete')">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch } from 'vue'
import { I } from '../../config/icons.js'
import { useAppStore } from '../../stores/app.js'
import { useDataStore } from '../../stores/data.js'
import { useDeadLinkChecker } from '../../composables/domain/useDeadLinkChecker.js'
import { favicon, domain, displayText } from '../../utils.js'
import { useEntitlement } from '../../composables/domain/useEntitlement.js'
import { useUIStore } from '../../stores/ui.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'
import { openBmModal, deleteBookmarkWithUndo } from '../../composables/domain/useBookmark.js'
import { showConfirm, toast, toastWithUndo } from '../../lib/toast.js'
import { debouncedSaveAppData, saveAppData } from '../../stores/app.js'
import { collectDescendantIds, sortBmIdsAncestorsFirst } from '../../lib/collectSubIds.js'
import { t, tN } from '../../i18n/index.js'

const store = useAppStore()
const dataStore = useDataStore()
// 保留 hook 调用（初始化 results/历史缓存），当前组件不再直接读取其返回值 ——
// 「未确认」Tab 已移除后此值无消费方，故以下划线前缀豁免 no-unused-vars。
const _deadLinkChecker = useDeadLinkChecker()
const visible = ref(false)
const tab = ref<'dead' | 'blocked'>('dead')
const selectMode = ref(false)
const selectedIds = ref(new Set<string>())

const deadList = computed(() =>
  dataStore.bookmarks.filter(b => !b.deletedAt && b.attributes?.['dead-link'] && !b.attributes?.['dead-link-ignored'])
)

function onImgError(e: Event) {
  (e.target as HTMLImageElement).classList.add('img-error')
}

const blockedList = computed(() =>
  dataStore.bookmarks.filter(b => !b.deletedAt && b.attributes?.['gfw-blocked'] && !b.attributes?.['dead-link-ignored'])
)

// 「未确认（inconclusive）」只作为内部判定状态存在：
// 不落标、不抹标、不进列表、不出现在界面上。
// 让用户看到一条「未确定」比什么都不显示更伤信任——测不准就别说话。
const currentList = computed(() => (tab.value === 'dead' ? deadList.value : blockedList.value))

/** 空态文案的链接类型标签（失效/被墙） */
const tabKindLabel = computed(() => (tab.value === 'dead' ? t('cards.deadLink') : t('cards.gfwBlocked')))

const allSelected = computed(() =>
  currentList.value.length > 0 && currentList.value.every(b => selectedIds.value.has(b.id))
)

watch(() => store.overlays.deadLinks, (v) => {
  if (v) {
    visible.value = true
    selectMode.value = false
    selectedIds.value = new Set()
    if (deadList.value.length) tab.value = 'dead'
    else if (blockedList.value.length) tab.value = 'blocked'
  } else {
    visible.value = false
  }
}, { immediate: true })

function switchTab(t: 'dead' | 'blocked') {
  tab.value = t
  selectedIds.value = new Set()
}

const { onMaskMouseDown, onMaskClick } = useMaskClose(close)

function close() {
  store.overlays.deadLinks = false
}

function onSelect(bmId: string) {
  openBmModal(bmId)
  close()
}

function onDelete(bmId: string) {
  deleteBookmarkWithUndo(bmId, true)
}

function onFindAlternative(b: { id: string; title: string; url: string }) {
  close()
  const name = displayText(b.title) || displayText(b.url) || ''
  const u = displayText(b.url) || ''
  store.openAiAssistant(`为失效死链「${name}」（${u}）寻找平替并自愈`)
}

function onWhitelist(b: { id: string; url: string; title: string }) {
  const host = domain(b.url)
  _deadLinkChecker.addToWhitelist(host)
  const bm = dataStore.bookmarkMap[b.id]
  if (bm) {
    const nextAttrs = { ...(bm.attributes || {}) }
    delete nextAttrs['dead-link']
    delete nextAttrs['gfw-blocked']
    nextAttrs['dead-link-ignored'] = true
    dataStore.updateBookmark(b.id, { attributes: nextAttrs })
    debouncedSaveAppData()
  }
  toast(t('settings.whitelistAdded', { d: host }))
}

/** 批量处理是 PRO 权益；逐个打开、删除、忽略对所有人开放 */
const { isPro } = useEntitlement()
function enterSelectMode() {
  if (!isPro.value) {
    toast(t('deadlinks.batchNeedsPro'), false)
    close()
    useUIStore().openPurchase()
    return
  }
  selectMode.value = true
  selectedIds.value = new Set()
}

function exitSelectMode() {
  selectMode.value = false
  selectedIds.value = new Set()
}

function toggleSelect(bmId: string) {
  const s = new Set(selectedIds.value)
  if (s.has(bmId)) s.delete(bmId)
  else s.add(bmId)
  selectedIds.value = s
}

function toggleSelectAll() {
  if (allSelected.value) {
    selectedIds.value = new Set()
  } else {
    selectedIds.value = new Set(currentList.value.map(b => b.id))
  }
}

function ignoreSelected() {
  const ids = [...selectedIds.value]
  if (!ids.length) return
  for (const id of ids) {
    const bm = dataStore.bookmarkMap[id]
    if (bm) {
      dataStore.updateBookmark(id, {
        attributes: { ...(bm.attributes || {}), 'dead-link-ignored': true }
      })
    }
  }
  debouncedSaveAppData()
  toast(tN('deadlinks.ignoredToast', ids.length))
  selectedIds.value = new Set()
  exitSelectMode()
}

function collectSubIds(id: string): string[] {
  // 与 useBatch.batchDelete 一致的父子语义：含所有子孙书签一起删
  return collectDescendantIds(pid => dataStore.childrenMap[pid], id)
}

function deleteSelected() {
  const count = selectedIds.value.size
  if (!count) return
  const ids = [...selectedIds.value]
  // A3-007：确认后再 close；取消时保持面板与多选态
  showConfirm(tN('deadlinks.confirmDelete', count), true).then(ok => {
    if (!ok) return
    // 复用底层 store 直删：deleteBookmark 会自动从所属组剔除并把组关系
    // 记到 _deletedGroupMemberships，undo/回收站恢复时能正确还原组关联。
    // 不再循环调 deleteBookmarkWithUndo(id, true) —— toastWithUndo 是单例，
    // 循环里 N 次会互相 dismissUndo 覆盖，最终只剩最后一个可撤销。
    const allIds: string[] = []
    ids.forEach(id => {
      const sub = collectSubIds(id)
      sub.forEach(bid => { dataStore.deleteBookmark(bid); allIds.push(bid) })
    })
    saveAppData()
    selectedIds.value = new Set()
    exitSelectMode()
    close()
    toastWithUndo(tN('deadlinks.deletedToast', count), () => {
      const sortedIds = sortBmIdsAncestorsFirst(allIds, dataStore._bmMap)
      sortedIds.forEach(bid => dataStore.restoreBookmark(bid))
      debouncedSaveAppData()
      toast(t('deadlinks.restored'))
    })
  })
}
</script>

<style scoped>
.dead-links-body{
  padding:0;
  max-height:60vh;
  overflow-y:auto;
}
.popover-tabs{display:flex;gap:0;flex:1}
.popover-actions{
  display:flex;gap:2px;
  margin-left:auto;
}
.pop-action-btn{
  display:flex;align-items:center;justify-content:center;
  width:30px;height:30px;
  border:1px solid var(--border);
  border-radius:var(--radius-md);
  background:var(--surface);
  color:var(--text-secondary);
  cursor:pointer;
  transition:var(--transition-normal);
}
.pop-action-btn svg{width:15px;height:15px}
.pop-action-pro{
  width:auto;gap:4px;padding:0 7px;
  font-size:var(--fs-2xs);font-weight:700;
}
.pop-action-btn:hover{
  border-color:var(--accent);
  color:var(--accent);
  background:var(--accent-light);
}
.pop-action-btn:disabled{
  opacity:0.4;cursor:not-allowed;
}
.pop-action-btn:disabled:hover{
  border-color:var(--border);
  color:var(--text-secondary);
  background:var(--surface);
}
.pop-action-danger:hover{
  border-color:var(--rose);
  color:var(--rose);
  background:var(--rose-light);
}
.pr-info{
  flex:1;min-width:0;
  display:flex;flex-direction:column;gap:2px;
}
.pr-name{
  font-size:var(--fs-sm);font-weight:600;
  color:var(--text);
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.popover-result .pr-info .pr-url{
  margin-left:0;max-width:100%;
  font-size:var(--fs-2xs);color:var(--text-muted);
  font-family:'JetBrains Mono',monospace;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
}
.pr-badge{
  display:inline-flex;align-items:center;
  padding:0 6px;height:18px;
  font-size:var(--fs-2xs);font-weight:700;
  border-radius:var(--radius-xs);
  flex-shrink:0;
}
.pr-badge.dead{
  color:var(--rose);
  background:var(--rose-light);
  border:1px solid var(--rose);
}
.pr-badge.blocked{
  color:var(--amber);
  background:var(--amber-light);
  border:1px solid var(--amber);
}
.pr-badge.unconfirmed{
  color:var(--text-muted);
  background:var(--bg-alt);
  border:1px solid var(--border);
  font-weight:600;
}
.pr-checkbox{
  width:18px;height:18px;
  border:2px solid var(--border);
  border-radius:var(--radius-xs);
  display:flex;align-items:center;justify-content:center;
  flex-shrink:0;
  transition:var(--transition-normal);
}
.pr-checkbox.checked{
  border-color:var(--accent);
  background:var(--accent);
}
.pr-checkbox svg{width:12px;height:12px;color:#fff}
.pr-item-actions{
  display:flex;align-items:center;gap:2px;
  flex-shrink:0;
}
.pr-act-btn{
  display:flex;align-items:center;justify-content:center;
  width:28px;height:28px;
  border:1px solid transparent;
  border-radius:var(--radius-md);
  background:transparent;
  color:var(--text-muted);
  cursor:pointer;
  text-decoration:none;
  transition:var(--transition-normal);
}
.pr-act-btn svg{width:14px;height:14px}
.pr-act-btn:hover{
  border-color:var(--accent);
  color:var(--accent);
  background:var(--accent-light);
}
.pr-delete{
  display:flex;align-items:center;justify-content:center;
  width:28px;height:28px;
  border:1px solid transparent;
  border-radius:var(--radius-md);
  background:transparent;
  color:var(--text-muted);
  cursor:pointer;
  flex-shrink:0;
  transition:var(--transition-normal);
}
.pr-delete svg{width:14px;height:14px}
.pr-delete:hover{
  border-color:var(--rose);
  color:var(--rose);
  background:var(--rose-light);
}
.popover-result.selected{
  background:var(--accent-light);
}
.tab-count{
  display:inline-flex;align-items:center;justify-content:center;
  min-width:16px;padding:2px 4px;
  border-radius:var(--radius-base);
  background:var(--rose);color:#fff;
  font-size:var(--fs-2xs);font-weight:700;
  line-height:1;
  margin-left:4px;
}
.tab-count-gfw{
  background:var(--amber,var(--amber));
}
.popover-result{
  display:flex;align-items:center;gap:10px;
  padding:10px 16px;
  cursor:pointer;
  transition:var(--transition-normal);
}
.popover-result:hover{
  background:var(--surface-hover);
}
.popover-result img{
  width:28px;height:28px;border-radius:var(--radius-sm);
  object-fit:cover;flex-shrink:0;
}
.popover-empty{
  justify-content:center;
  color:var(--text-muted);
  font-size:var(--fs-sm);
  padding:20px;
  cursor:default;
}
.popover-empty:hover{background:none}
</style>
