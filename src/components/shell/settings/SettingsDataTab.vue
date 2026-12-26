<template>
  <div class="settings-tab-panel" data-testid="settings-panel-data">
    <div class="sp-tab-header">
      <h3 class="sp-tab-title">{{ t('settings.tabData') }}</h3>
    </div>

    <VaultSyncSettings v-if="uiStore.curSpace === 'vault'" />

    <div class="sp-card">
      <div class="sp-card-head">{{ t('settings.storageAndSnapshots') }}</div>
      <div v-if="storageInfo" class="sp-card-row">
        <div class="sp-row-meta">
          <span class="sp-row-title">{{ t('settings.storageOccupied') }}</span>
          <span class="sp-row-desc">{{ t('settings.storageOccupiedDesc', { used: storageInfo.label, percent: storageInfo.percent }) }}</span>
        </div>
        <div class="sp-row-ctrl sp-storage-ctrl">
          <div class="sp-storage-track">
            <div class="sp-storage-bar" :style="{ width: storageInfo.percent + '%', background: storageBarColor }"></div>
          </div>
        </div>
      </div>
      <div class="sp-card-row">
        <div class="sp-row-meta">
          <span class="sp-row-title">{{ t('settings.trash') }}</span>
        </div>
        <div class="sp-row-ctrl">
          <button class="btn btn-secondary btn-sm" @click.stop="onOpenTrash">
            <span aria-hidden="true" v-html="trashIcon"></span>
            {{ t('settings.trash') }}
          </button>
        </div>
      </div>
      <div class="sp-card-row">
        <div class="sp-row-meta">
          <span class="sp-row-title">{{ t('settings.historyMax') }}</span>
          <span class="sp-row-desc">{{ t('settings.historyMaxDesc', { n: uiStore.historyMax }) }}</span>
        </div>
        <div class="sp-row-ctrl sp-range-ctrl">
          <input type="range" class="sp-range" min="5" max="30" step="1" v-model.number="uiStore.historyMax" @change="onHistoryMaxChange" />
          <span class="sp-range-hint">{{ uiStore.historyMax }}</span>
        </div>
      </div>
    </div>

    <div class="sp-card sp-overflow-visible">
      <div class="sp-card-head">{{ t('settings.backupAndMigration') }}</div>
      <div class="sp-card-row">
        <div class="sp-row-meta">
          <span class="sp-row-title">{{ t('settings.import') }}</span>
          <span class="sp-row-desc">{{ t('settings.importDesc') }}</span>
        </div>
        <div class="sp-row-ctrl">
          <button class="btn btn-secondary btn-sm" @click.stop="onTriggerImport">
            <span aria-hidden="true" v-html="I.import"></span>
            {{ t('settings.import') }}
          </button>
        </div>
      </div>
      <div v-if="undo" class="sp-card-row" data-testid="lv-import-undo-row">
        <div class="sp-row-meta">
          <span class="sp-row-title">{{ t('importGuide.undo.title') }}</span>
          <span class="sp-row-desc">
            {{ t('importGuide.undo.desc', { source: undo.source, date: new Date(undo.at).toLocaleDateString(), n: undoCount(undo) }) }}
            <a v-if="undo.snapshot" class="sp-ext-guide" href="#" data-testid="lv-import-snapshot" @click.prevent="downloadPreImport">{{ t('importGuide.undo.download') }}</a>
          </span>
        </div>
        <div class="sp-row-ctrl">
          <button class="btn btn-secondary btn-sm" data-testid="lv-import-undo" @click.stop="onUndoImport">{{ t('importGuide.undo.button') }}</button>
        </div>
      </div>
      <!-- 没装扩展的电脑用户：安静地放一个入口，不弹提示 -->
      <div v-if="showExtInstall" class="sp-card-row" data-testid="lv-ext-install-row">
        <div class="sp-row-meta">
          <span class="sp-row-title">{{ t('settings.extInstall') }}</span>
          <span class="sp-row-desc">
            {{ t(isEdge ? 'settings.extInstallDesc' : 'settings.extInstallDescOther') }}
            <a v-if="isEdge" class="sp-ext-guide" href="/extension-guide.html" target="_blank" rel="noopener noreferrer">{{ t('settings.extGuide') }}</a>
          </span>
        </div>
        <div class="sp-row-ctrl">
          <a
            class="btn btn-secondary btn-sm"
            data-testid="lv-ext-install"
            :href="isEdge ? EDGE_ADDON_URL : '/extension-guide.html'"
            target="_blank"
            rel="noopener noreferrer"
          >{{ t(isEdge ? 'settings.extInstallButton' : 'settings.extGuide') }}</a>
        </div>
      </div>
      <!-- 扩展 2.1.1：侧边栏里一键读取浏览器书签导入 -->
      <div v-if="extStore.active && extStore.caps.browserBookmarks" class="sp-card-row" data-testid="lv-ext-bm-import-row">
        <div class="sp-row-meta">
          <span class="sp-row-title">{{ t('extPanel.bmImportTitle') }}</span>
          <span class="sp-row-desc">{{ t('extPanel.bmImportDesc') }}</span>
          <span v-if="extStore.bookmarksPending" class="sp-row-desc" style="color: var(--primary)">{{ t('extPanel.bmImportWaiting') }}</span>
        </div>
        <div class="sp-row-ctrl">
          <button
            class="btn btn-secondary btn-sm"
            data-testid="lv-ext-bm-import"
            :disabled="extStore.bookmarksPending"
            @click.stop="requestBrowserBookmarks()"
          >
            <span aria-hidden="true" v-html="I.import"></span>
            {{ t('extPanel.bmImportButton') }}
          </button>
        </div>
      </div>
      <div class="sp-card-row">
        <div class="sp-row-meta">
          <span class="sp-row-title">{{ t('settings.export') }}</span>
        </div>
        <div class="sp-row-ctrl">
          <div class="sp-export-dropdown" @click.stop>
            <button class="btn btn-secondary btn-sm" @click="exportMenuOpen = !exportMenuOpen">
              <span aria-hidden="true" v-html="I.export"></span>
              {{ t('settings.export') }}
              <span class="sp-caret" :class="{ open: exportMenuOpen }">›</span>
            </button>
            <div v-if="exportMenuOpen" class="sp-export-menu">
              <button class="sp-export-item" @click="onExport('json')">
                <span class="sp-export-name">{{ t('settings.exportJson') }}</span>
                <span class="sp-export-hint">{{ exportKeepSensitive ? t('settings.exportJsonHintFull') : t('settings.exportJsonHint') }}</span>
              </button>
              <button class="sp-export-item" @click="onExport('html')">
                <span class="sp-export-name">{{ t('settings.exportHtml') }}</span>
                <span class="sp-export-hint">{{ t('settings.exportHtmlHint') }}</span>
              </button>
              <button class="sp-export-item" @click="onExport('csv')">
                <span class="sp-export-name">{{ t('settings.exportCsv') }}</span>
                <span class="sp-export-hint">{{ t('settings.exportCsvHint') }}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
      <div class="sp-card-row" @click="onToggleExportKeepSensitive" style="cursor: pointer;" data-testid="lv-export-sensitive-toggle">
        <div class="sp-row-meta">
          <span class="sp-row-title">{{ t('settings.exportKeepSensitive') }}</span>
          <span class="sp-row-desc">{{ t('settings.exportKeepSensitiveHint') }}</span>
        </div>
        <div class="sp-row-ctrl">
          <div class="sp-toggle-pill" :class="{ active: exportKeepSensitive }">
            <span class="sp-switch"></span>
          </div>
        </div>
      </div>
    </div>

  </div>
</template>

<script setup lang="ts">
/** 设置面板 ·「数据与备份（导入导出 / 回收站 / 历史保留 / 存储用量）」标签页。共享实例经 settingsContext 注入，见该文件说明。 */
import { computed, defineAsyncComponent, onMounted, ref, shallowRef, watch, onBeforeUnmount } from 'vue'
import { useUIStore } from '../../../stores/ui.js'
import { useDataStore } from '../../../stores/data.js'
import { useAppStore } from '../../../stores/app.js'
import { storageBarColorFor } from '../storageBarColor.js'
import { useExtPanelStore } from '../../../stores/extPanel.js'
// 静态引入：「导入」要在点击处理里同步发消息，外壳借这次点击申请读取书签权限
import { requestBrowserBookmarks } from '../../../composables/useExtBrowserTools.js'
import { exportData, exportHTML, exportCSV, getExportKeepSensitive, setExportKeepSensitive } from '../../../composables/domain/useDataIO.js'
import { readUndo, undoCount, undoLastImport, downloadPreImport } from '../../../composables/domain/importUndo.js'
import { pushNavState } from '../../../composables/interaction/useKeyboardOps.js'
import { I } from '../../../config/icons.js'
import { EDGE_ADDON_URL } from '../../../config/urls.js'
import { isDesktopEdge } from '../../../lib/browserEnv.js'
import { toast } from '../../../lib/toast.js'
import { t } from '../../../i18n/index.js'

const VaultSyncSettings = defineAsyncComponent(() => import('./VaultSyncSettings.vue'))
const uiStore = useUIStore()
// 导入确认发生在别处，进出私密空间时也要重新读
const undo = shallowRef(readUndo())
watch(() => uiStore.curSpace, () => { undo.value = readUndo() })
async function onUndoImport() {
  await undoLastImport()
  undo.value = readUndo()
}
const extStore = useExtPanelStore()

// 扩展只上架了 Edge 电脑版：Edge 直达商店，其他电脑浏览器看说明，手机不显示（手机版 Edge 的标识是 EdgA / EdgiOS）
const isEdge = isDesktopEdge()
const isMobileBrowser = /Mobi|Android|iPhone|iPad/i.test(navigator.userAgent)
const showExtInstall = computed(() => !extStore.active && !isMobileBrowser && !uiStore.touchUi)

const dataStore = useDataStore()

function triggerImport() { const el = document.getElementById('importFile') as HTMLInputElement | null; if (el) { el.accept = '.json,.html,.htm,.csv'; el.click() } }

const appStore = useAppStore()

const storageInfo = computed(() => {
  try { return appStore.getStorageInfo() } catch { return null }
})

const storageBarColor = computed(() => storageBarColorFor(storageInfo.value?.percent))

const trashCount = computed(() => dataStore.trashCount)

const trashIcon = computed(() => trashCount.value > 0 ? I.trashFull : I.trash)

function onHistoryMaxChange() {
  uiStore.historyMax = Math.min(30, Math.max(5, uiStore.historyMax))
  uiStore.saveUIState()
}

function onOpenTrash() { pushNavState(); uiStore.panels.trash = true; uiStore.panels.settings = false }

function onTriggerImport() { triggerImport(); uiStore.panels.settings = false }

const exportMenuOpen = ref(false)

function onExport(fmt: 'json' | 'html' | 'csv') {
  if (fmt === 'json') exportData()
  else if (fmt === 'html') exportHTML()
  else if (fmt === 'csv') exportCSV()
  exportMenuOpen.value = false
  uiStore.panels.settings = false
}

// 导出是否保留敏感内容（username/password）：默认关闭，分类导出/完整备份按此开关清洗
const exportKeepSensitive = ref(getExportKeepSensitive())

function onToggleExportKeepSensitive() {
  exportKeepSensitive.value = !exportKeepSensitive.value
  setExportKeepSensitive(exportKeepSensitive.value)
  toast(exportKeepSensitive.value ? t('settings.exportSensitiveOn') : t('settings.exportSensitiveOff'))
}

function _closeExportMenu(e: MouseEvent) {
  const t = e.target as HTMLElement
  if (!t.closest('.sp-export-dropdown')) exportMenuOpen.value = false
}

// 导出下拉菜单：点击外部收起
onMounted(() => document.addEventListener('click', _closeExportMenu))

onBeforeUnmount(() => document.removeEventListener('click', _closeExportMenu))
</script>

<style scoped>
.sp-ext-guide { margin-left: 4px; color: var(--primary); }
.sp-row-ctrl a.btn { text-decoration: none; }
</style>
