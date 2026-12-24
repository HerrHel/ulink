<template>
  <div id="syncStatusPopover" class="ssp-popover" :class="{ visible: store.open }">
    <div class="ssp-head">
      <span class="ssp-dot" :class="state.dotClass"></span>
      <span class="ssp-label">{{ state.label }}</span>
    </div>
    <div v-if="sync.syncError.value && state.level === 'error'" class="ssp-error">
      {{ sync.syncError.value }}
    </div>
    <!-- 配额触顶：安抚文案优先于原始报错（用户最需要知道的是本地数据安全） -->
    <div v-if="state.level === 'quota'" class="ssp-error ssp-error-quota">
      {{ t('sync.quotaFullNotice') }}
    </div>
    <div class="ssp-actions">
      <button
        class="btn btn-ghost btn-sm ssp-btn"
        :disabled="!canRetry"
        :class="{ 'ssp-btn-primary': canRetry }"
        @click="onRetry"
      >
        <span aria-hidden="true" v-html="I.refresh"></span>{{ t('sync.retrySync') }}
      </button>
      <button
        v-if="state.level === 'conflict'"
        class="btn btn-ghost btn-sm ssp-btn"
        @click="onViewConflicts"
      >
        <span aria-hidden="true" v-html="I.alert"></span>{{ t('sync.viewConflicts') }}
      </button>
      <button
        class="btn btn-ghost btn-sm ssp-btn"
        :title="t('sync.resyncAllHint')"
        :disabled="resyncing"
        @click="onResyncAll"
      >
        <span aria-hidden="true" v-html="I.cloud"></span>{{ t('sync.resyncAll') }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { watch, onUnmounted, ref, computed } from 'vue'
import { useSyncStatusStore } from '../../stores/overlay.js'
import { useSyncState } from '../../composables/ui/useSyncStatus.js'
import { useCloudSync } from '../../composables/domain/useCloudSync.js'
import { I } from '../../config/icons.js'
import { toast } from '../../lib/toast.js'
import { t } from '../../i18n/index.js'

const store = useSyncStatusStore()
const state = useSyncState()
const sync = useCloudSync()
const resyncing = ref(false)

/** 重试按钮可用态：error / offline / quota（触顶后升级了空间也需手动触发一轮） */
const canRetry = computed(() =>
  state.value.level === 'error' || state.value.level === 'offline' || state.value.level === 'quota')

function onRetry() {
  if (!canRetry.value) return
  toast(t('sync.startSync'))
  sync.fullSync()
  store.hide()
}

/**
 * 强制全量重传：清空队列后按「云端缺失」重新入队本地数据并推送。
 *
 * 普通「重试同步」(fullSync) 只推队列里**剩下**的 op；而 op 失败重试到上限后会被
 * 永久移除（死信），这类数据此后无论如何重试都不会再上云。本入口重建队列，
 * 让它们重新获得推送机会——典型场景见 useCloudSync 的 resyncAllToCloud 注释。
 */
async function onResyncAll() {
  if (resyncing.value) return
  resyncing.value = true
  toast(t('sync.startSync'))
  try {
    const ok = await sync.resyncAllToCloud()
    toast(ok ? t('sync.resyncAllDone') : t('sync.resyncAllFailed'), ok)
  } finally {
    resyncing.value = false
  }
  store.hide()
}

function onViewConflicts() {
  sync.resetConflictBannerDismissed()
  store.hide()
}

function _closeOnOutsideClick(e: MouseEvent) {
  const pop = document.getElementById('syncStatusPopover')
  if (pop && !pop.contains(e.target as Node) && !(e.target as HTMLElement).closest('#btnSettings')) {
    store.hide()
  }
}

// A3-006：不覆写 store show/hide；watch open 增删 document 监听，避免重挂叠层
watch(() => store.open, (open) => {
  if (open) document.addEventListener('click', _closeOnOutsideClick)
  else document.removeEventListener('click', _closeOnOutsideClick)
}, { immediate: true }) // 异步加载：可能在本组件就绪前就已点开

onUnmounted(() => {
  document.removeEventListener('click', _closeOnOutsideClick)
  if (store.open) store.hide()
})
</script>

<style>
.ssp-popover{
  position:fixed;top:52px;right:12px;
  transform:translateY(8px);opacity:0;
  width:240px;background:var(--surface);border:1px solid var(--border);
  border-radius:var(--radius-lg);box-shadow:var(--shadow-card);
  z-index:200;overflow:hidden;pointer-events:none;
  transition:opacity 0.2s,transform 0.2s;
}
.ssp-popover.visible{
  opacity:1;transform:translateY(0);pointer-events:auto;
}
.ssp-head{
  display:flex;align-items:center;gap:8px;
  padding:10px 14px;border-bottom:1px solid var(--border-light);
}
.ssp-dot{
  width:8px;height:8px;border-radius:50%;flex-shrink:0;
}
.ssp-dot.dot-ok{background:var(--emerald)}
.ssp-dot.dot-pending{background:var(--amber,var(--amber))}
.ssp-dot.dot-syncing{background:var(--accent);animation:dot-pulse 1s ease-in-out infinite}
.ssp-dot.dot-error{background:var(--rose)}
.ssp-dot.dot-conflict{background:var(--rose);animation:dot-pulse 1s ease-in-out infinite}
.ssp-dot.dot-offline{background:var(--text-muted,#9ca3af)}
.ssp-label{font-size:var(--fs-sm);font-weight:500;color:var(--text)}
.ssp-error{
  padding:8px 14px;font-size:var(--fs-2xs);color:var(--rose);
  background:rgba(239,68,68,.06);border-bottom:1px solid var(--border-light);
  word-break:break-all;
}
.ssp-error-quota{color:var(--amber,#b45309);background:rgba(245,158,11,.08)}
.ssp-actions{
  display:flex;gap:6px;padding:10px 14px;
}
.ssp-btn{flex:1;justify-content:center}
.ssp-btn:disabled{opacity:.4;cursor:not-allowed}
.ssp-btn-primary{color:var(--accent);border-color:var(--accent)}
</style>
