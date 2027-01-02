<template>
<!-- E2-001：Auth/Toast/Confirm 常驻在 MainLayout 父级。分享态不再是独立页面，
     而是主应用内的只读状态（见 stores/share.ts），与常规模式共用同一套覆盖层。 -->
<ErrorBoundary name="MainLayout">
  <dialog v-if="syncStore.ownerBlocked" ref="ownerDialog" class="owner-dialog" @cancel.prevent>
    <p>{{ t('sync.ownerSwitchFailed') }}</p>
    <button class="btn btn-primary" :disabled="ownerBusy" @click="retryOwner">{{ t('common.retry') }}</button>
    <button class="btn btn-ghost" :disabled="ownerBusy" @click="cancelOwner">{{ t('userPopover.signOut') }}</button>
  </dialog>
<div class="lv-panel" :class="{ 'share-mode-layout': !!uiStore.shareMode, 'ext-panel-mode': extPanelActive }">
  <AppNav v-if="!uiStore.shareMode" />
  <input type="file" id="importFile" accept=".json,.html,.htm,.csv" style="display:none" @change="handlers.onImportFile">
  <div v-if="!uiStore.shareMode" class="resize-handle" id="resizeLeft"></div>
  <div class="panel-main">
    <div class="panel-main-inner">
      <AppHeader @toggle-rail="toggleRail" @exit-focus="handlers.onExitGroupFocus" @focus-title-change="handlers.onFocusTitleChange" @toggle-detail="toggleDetailPanel" @search="handlers.onSearch" @focus-edit-group="handlers.onFocusEditGroup" @focus-share-group="handlers.onFocusShareGroup" />
      <BatchBottom v-if="batchReady && !uiStore.shareMode && uiStore.activeView !== 'ai'" @batch-move="handlers.onBatchMove" @batch-delete="handlers.onBatchDelete" />
      <div class="panel-content-stage">
        <div v-if="!uiStore.shareMode && uiStore.activeView !== 'ai'" class="filter-bar-wrap">
          <FilterBar @exit-focus="handlers.onExitGroupFocus" @focus-add-bm="handlers.onFocusAddBm" @focus-edit-group="handlers.onFocusEditGroup" @focus-undo="handlers.onFocusUndo" @focus-redo="handlers.onFocusRedo" @toggle-attr-filter="handlers.onToggleAttrFilter" @add-bookmark="handlers.onAddBookmark" />
          <BatchBar v-if="batchReady" @batch-move="handlers.onBatchMove" @batch-delete="handlers.onBatchDelete" />
        </div>
        <div class="panel-content" id="panelContent" :style="uiStore.activeView === 'ai' ? 'padding: 0; display: flex; flex-direction: column;' : ''">
          <!-- 沉浸式 AI 对话工作区 -->
          <AiWorkspace v-if="uiStore.activeView === 'ai' && !uiStore.shareMode" />
          <!-- 分享只读态：加载 / 出错时的占位（成功态由 CardGrid 按聚焦/分类渲染） -->
          <template v-else>
            <div v-if="share.loading" class="share-state">
              <div class="share-spinner"></div>
              <span>{{ t('share.loading') }}</span>
            </div>
            <div v-else-if="share.error" class="share-state share-state-error">
              <p>{{ share.error }}</p>
              <button class="btn btn-ghost btn-sm" @click="share.retry()">{{ t('common.retry') }}</button>
            </div>
            <ErrorBoundary name="CardGrid" v-else>
              <ExtPanelCurrentPage v-if="extPanelActive && !uiStore.shareMode" />
              <WorkspaceGuideBanner
                v-if="retentionPrompt"
                :prompt="retentionPrompt"
                :edge-url="EDGE_ADDON_URL"
                :touch="uiStore.touchUi"
                :guest="!authStore.isLoggedIn"
                @login="authStore.authModalOpen = true"
                @ai-organize="onRetentionAiOrganize"
                @import="openImportGuide"
                @dismiss="onRetentionDismiss"
              />
              <SearchScope />
              <CardGrid />
              <SiteBeian v-if="!uiStore.shareMode && !extPanelActive" />
              <footer v-if="uiStore.shareMode" class="share-footer">
                <div class="share-footer-inner">
                  <div class="share-footer-brand">
                    <BrandLogo :size="20" />
                    <span class="footer-name">{{ t('common.appName') }}</span>
                  </div>
                  <p class="share-footer-slogan">{{ isZh ? '个人书签与知识库 · 随时随地整理分享' : 'Personal bookmarks & knowledge vault' }}</p>
                  <a class="share-footer-cta" href="/">{{ isZh ? '免费体验与链 ulink →' : 'Try ulink for free →' }}</a>
                  <span class="share-footer-copy">© {{ currentYear }} ulink</span>
                </div>
              </footer>
            </ErrorBoundary>
          </template>
        </div>
        <BackToTop v-if="uiStore.activeView !== 'ai'" />
      </div>
      <BatchPopover v-if="moveReady && !uiStore.shareMode" />
      <EdgeStagingSidebar v-if="!uiStore.shareMode && !uiStore.isMobile" />
      <!-- 分享只读态没有暂存架，速览卡片单独挂载：笔记里点「详」照样能看完整卡片 -->
      <CornerInspectorCard v-if="uiStore.shareMode || (uiStore.isMobile && previewReady)" :is-dock-visible="false" :dock-panel-style="{ top: '72px', bottom: 'auto' }" />
    </div>
    <div v-if="!uiStore.shareMode && uiStore.activeView !== 'ai'" class="resize-handle" id="resizeRight"></div>
    <DetailPanel v-if="detailReady && !uiStore.shareMode && uiStore.activeView !== 'ai'" />
  </div>
</div>

<ErrorBoundary name="Modals">
<template v-if="store.modals.bookmark">
  <BookmarkModal />
</template>
<template v-if="store.modals.category">
  <CategoryModal />
</template>
<template v-if="store.modals.attribute">
  <AttributeModal />
</template>
<template v-if="store.modals.groupEdit">
  <GroupEditModal />
</template>
<template v-if="store.modals.share">
  <ShareModal />
</template>
<template v-if="store.modals.purchase">
  <PurchaseModal :visible="store.modals.purchase" :current-plan-id="entService.planId.value" @close="store.modals.purchase = false" />
</template>
<template v-if="store.modals.aiEnrich">
  <AiEnrichModal />
</template>
<MessagesModal v-if="uiStore.overlays.messages" />
<TrashPanel v-if="store.panels.trash" :open="store.panels.trash" @close="store.panels.trash = false" />
<HistoryPanel v-if="store.panels.history" :open="store.panels.history" :item-id="store.historyItemId" :item-type="store.historyItemType" @close="store.panels.history = false" />
<E2ESetupModal :open="store.modals.e2eSetup" @close="store.modals.e2eSetup = false" />
<SetPasswordModal :open="store.modals.setPassword" @close="store.modals.setPassword = false" />
<E2EUnlockModal :open="store.modals.e2eUnlock" :initial-mode="store.e2eUnlockInitialMode" @close="onE2EClose" @unlocked="onE2EUnlocked" />
<E2ECanaryConflictModal :open="store.modals.e2eCanaryConflict" @close="store.modals.e2eCanaryConflict = false" />
<VaultSetupModal :open="store.modals.vaultSetup" @close="store.modals.vaultSetup = false" />
<VaultUnlockModal :open="store.modals.vaultUnlock" @close="onVaultClose" @unlocked="onVaultUnlocked" />
</ErrorBoundary>

<ErrorBoundary name="Overlays">
<ContextMenu /><ActionSheet v-if="sheetReady" /><FormatToolbar v-if="uiStore.isMobile" /><MentionDropdown />
<AddPopover />
<DeadLinksPopover v-if="linksReady" />
<SyncConflictBanner />
<RenewalReminderBanner />
<CommandPalette />
<ShortcutHelpPanel />
<UserPopover />
</ErrorBoundary>

<div class="dp-overlay" id="dpOverlay" :class="{ show: store.panels.detail && isMobile() }" @click="store.panels.detail = false"></div>
<div class="overlay" id="railOverlay" :class="{ show: store.panels.rail }" @click="closeRail"></div>
</ErrorBoundary>
<!-- 全局覆盖层：分享态与主布局共用 -->
<FileDropOverlay />
<ConfirmModal />
<ChoiceModal />
<ImportPreviewModal v-if="importPreviewOpen" />
<ImportGuideModal v-if="importGuideOpen" />
<AuthModal />
<ExtReaderDialog v-if="extPanelStore.readerBookmarkId && extPanelActive" />
<ToastContainer />
</template>

<script setup lang="ts">
import { ref, defineAsyncComponent, onMounted, watch, computed } from 'vue'
import { previewRequest, secretRequest } from './stores/importPreview.js'
import { useAppStore } from './stores/app.js'
import { isMobile } from './utils.js'
import { toggleDetailPanel, toggleRail, closeRail } from './composables/ui/useUI.js'
import { useApp } from './composables/useApp.js'
import { useFunnelStats } from './composables/useFunnelStats.js'
// 文件拖放分流需在首屏即挂监听（否则拖入文件会被浏览器直接打开），故同步引入；分享页也挂（拒收文件）
import FileDropOverlay from './components/overlays/FileDropOverlay.vue'
// 提示与「撤销」有时效，组件晚到就等于没提示过，故不懒加载（弱网下懒加载分包要 20 秒左右才到）
import ToastContainer from './components/overlays/ToastContainer.vue'
import { useAppHandlers } from './composables/useAppHandlers.js'
import { useAppLifecycle, onShareRoute, whenDataReady } from './composables/useAppLifecycle.js'
import { useE2E } from './composables/domain/useE2E.js'
import { useCloudSync } from './composables/domain/useCloudSync.js'
import { useVault } from './composables/domain/useVault.js'
import { useEntitlement } from './composables/domain/useEntitlement.js'
import { useE2EStore } from './stores/e2e.js'
import { useVaultStore } from './stores/vault.js'
import { useActionSheetStore } from './stores/actionSheet.js'
import { useBatchMoveStore } from './stores/overlay.js'
import { useUIStore } from './stores/ui.js'
import { useDataStore } from './stores/data.js'
import { K_SESSION_HINT, useAuthStore } from './stores/auth.js'
import { safeGetItem } from './lib/storageSafe.js'
import AuthModalPlaceholder from './components/modals/AuthModalPlaceholder.vue'
import { useSyncStore } from './stores/sync.js'
import { useShareStore } from './stores/share.js'
import {
  coldImportBannerVisible,
  coldImportDismissedState,
  clearGuestShareSaved,
  clearOrganizePending,
  dismissColdImportPrompt,
  dismissGuestSyncPrompt,
  guestShareSavedState,
  guestSyncDismissedState,
  guestSyncReminderCount,
  guestSyncSnoozedState,
  countCustomBookmarks,
  countUncategorized,
  importGuideOpen,
  openImportGuide,
  pickImportFile,
  pickWorkspacePrompt,
  organizePendingState,
  organizeRunningState,
  snoozeGuestSyncPrompt,
  syncRetentionFromStorage,
  dismissWebSaveGuide,
  markWebSaved,
  markWebSaveGuideShown,
  markWebSaveReady,
  webSaveGuideStage,
  webSaveSnoozedState,
} from './lib/retentionPrompts.js'
import { getDataOwner, GUEST_OWNER, isSyncAllowedFor } from './lib/dataOwner.js'
import { toast } from './lib/toast.js'
import { EDGE_ADDON_URL } from './config/urls.js'
import { useI18n } from './i18n/index.js'
import BrandLogo from './components/ui/BrandLogo.vue'
import AppHeader from './components/shell/AppHeader.vue'
import FilterBar from './components/shell/FilterBar.vue'
import CardGrid from './components/cards/CardGrid.vue'
import SiteBeian from './components/shell/SiteBeian.vue'
import AppNav from './components/shell/AppNav.vue'
import ErrorBoundary from './components/ui/ErrorBoundary.vue'
import { useExtPanel } from './composables/useExtPanel.js'
import { useExtPanelStore } from './stores/extPanel.js'
import AiWorkspaceSkeleton from './components/chat/AiWorkspaceSkeleton.vue'
import DetailPanelSkeleton from './components/shell/DetailPanelSkeleton.vue'
/** 异步分包超过该时长仍未就绪才显示骨架屏，快网下不闪 */
const ASYNC_SKELETON_DELAY = 150
// 桌面侧栏维持常驻，手机首次打开才下载 AI 对话链路。
// useResize 以 MutationObserver 等待 #detailPanel 出现，对异步渲染安全。
// 弱网下分包未到时显示同位置骨架屏（占位不带 #detailPanel，useResize 仍等真面板）
const DetailPanel = defineAsyncComponent({
  loader: () => import('./components/shell/DetailPanel.vue'),
  loadingComponent: DetailPanelSkeleton,
  delay: ASYNC_SKELETON_DELAY,
})
// 往下滚才用得到，不进首屏包
// 进入批量模式才可见，不占首屏
const BatchBar = defineAsyncComponent(() => import('./components/shell/BatchBar.vue'))
const BatchBottom = defineAsyncComponent(() => import('./components/shell/BatchBottom.vue'))
const BackToTop = defineAsyncComponent(() => import('./components/shell/BackToTop.vue'))
const EdgeStagingSidebar = defineAsyncComponent(() => import('./components/shell/EdgeStagingSidebar.vue'))
const CornerInspectorCard = defineAsyncComponent(() => import('./components/shell/CornerInspectorCard.vue'))

const { t, locale: curLocale } = useI18n()
const isZh = computed(() => curLocale.value === 'zh-CN')
const currentYear = new Date().getUTCFullYear()
// PERF-5：非首屏 overlay / modal 全部 async，切断启动链
// 浏览器扩展侧边栏模式（/app?mode=panel，被扩展 iframe 嵌入）：尽早判定，后续 ext_save 会清掉 URL 参数
const extPanelStore = useExtPanelStore()
const extPanelActive = useExtPanel()
const ExtPanelCurrentPage = defineAsyncComponent(() => import('./components/shell/ExtPanelCurrentPage.vue'))
import SearchScope from './components/shell/SearchScope.vue'
import WorkspaceGuideBanner from './components/shell/WorkspaceGuideBanner.vue'
const ExtReaderDialog = defineAsyncComponent(() => import('./components/shell/ExtReaderDialog.vue'))

// 点「AI 助手」后书签列表即隐藏，分包未到时用骨架屏占住主区域，避免整块空白
const AiWorkspace = defineAsyncComponent({
  loader: () => import('./components/chat/AiWorkspace.vue'),
  loadingComponent: AiWorkspaceSkeleton,
  delay: ASYNC_SKELETON_DELAY,
})
const AddPopover = defineAsyncComponent(() => import('./components/overlays/AddPopover.vue'))
const DeadLinksPopover = defineAsyncComponent(() => import('./components/overlays/DeadLinksPopover.vue'))
const ContextMenu = defineAsyncComponent(() => import('./components/overlays/ContextMenu.vue'))
const ActionSheet = defineAsyncComponent(() => import('./components/overlays/ActionSheet.vue'))
const BatchPopover = defineAsyncComponent(() => import('./components/overlays/BatchPopover.vue'))
const FormatToolbar = defineAsyncComponent(() => import('./components/editor/FormatToolbar.vue'))
const MentionDropdown = defineAsyncComponent(() => import('./components/overlays/MentionDropdown.vue'))
const SyncConflictBanner = defineAsyncComponent(() => import('./components/overlays/SyncConflictBanner.vue'))
// 到期前续费提醒（仅 PRO 且到期前 7 天内才渲染内容；异步加载不进首屏）
const RenewalReminderBanner = defineAsyncComponent(() => import('./components/overlays/RenewalReminderBanner.vue'))
const CommandPalette = defineAsyncComponent(() => import('./components/overlays/CommandPalette.vue'))
const ShortcutHelpPanel = defineAsyncComponent(() => import('./components/overlays/ShortcutHelpPanel.vue'))
const UserPopover = defineAsyncComponent(() => import('./components/overlays/UserPopover.vue'))
const ConfirmModal = defineAsyncComponent(() => import('./components/modals/ConfirmModal.vue'))
const ChoiceModal = defineAsyncComponent(() => import('./components/modals/ChoiceModal.vue'))
// 导入预览没下载到时按取消处理，别让导入一直挂着
const ImportPreviewModal = defineAsyncComponent(async () => {
  const mod = await import('./components/modals/ImportPreviewModal.vue').catch(() => null)
  if (mod) return mod
  previewRequest.value?.resolve(null)
  secretRequest.value?.resolve('cancel')
  throw new Error('ImportPreviewModal chunk load failed')
})
const importPreviewOpen = computed(() => !!previewRequest.value || !!secretRequest.value)
// 步骤弹窗没下载到时退回直接选文件，别让按钮点了没反应（失败可能以 undefined 兑现，见 loadAuthModal）
const ImportGuideModal = defineAsyncComponent(async () => {
  const mod = await import('./components/modals/ImportGuideModal.vue').catch(() => null)
  if (mod) return mod
  importGuideOpen.value = false
  pickImportFile()
  throw new Error('ImportGuideModal chunk load failed')
})
/** 加载失败时 main.ts 的 vite:preloadError 处理会让 import() 以 undefined 兑现，这里还原成报错才能走到失败提示 */
const loadAuthModal = async () => {
  const mod = await import('./components/modals/AuthModal.vue')
  if (!mod) throw new Error('AuthModal chunk load failed')
  return mod
}
// 登录弹窗挂在模板末尾，弱网下要排在三十来个懒加载分包后面（实测点登录后等了 35 秒以上）。
// 没登录的人随时可能点登录，趁其他分包还没开始就先下它；到之前点了则先显示占位弹窗
if (safeGetItem(K_SESSION_HINT) !== '1') void loadAuthModal().catch(() => { /* 失败由下面的 errorComponent 提示 */ })
const AuthModal = defineAsyncComponent({
  loader: loadAuthModal,
  loadingComponent: AuthModalPlaceholder,
  errorComponent: AuthModalPlaceholder,
  delay: 0,
})
import { closeBmModal, saveFromExtension } from './composables/domain/useBookmark.js'
import { closeGroupEdit } from './composables/domain/useGroup.js'
import { closeAttrModal, closeCatModal } from './composables/ui/useUI.js'
import { lazyModal } from './lib/offlineChunk.js'
import { parseSharedLink } from './lib/sharedLink.js'
import { detectShareRoute, parseCategoryShareRoute } from './composables/domain/useDataShare.js'

// 点了才下载的弹窗：离线缓存没装好就断网时，提示并收起，联网后再点即可打开
const BookmarkModal = lazyModal(() => import('./components/modals/BookmarkModal.vue'), closeBmModal)
const CategoryModal = lazyModal(() => import('./components/modals/CategoryModal.vue'), closeCatModal)
const AttributeModal = lazyModal(() => import('./components/modals/AttributeModal.vue'), closeAttrModal)
const GroupEditModal = lazyModal(() => import('./components/modals/GroupEditModal.vue'), closeGroupEdit)
const ShareModal = lazyModal(() => import('./components/modals/ShareModal.vue'), () => store.closeShareModal())
// 异步组件：常驻挂载语义不变，但代码在首屏渲染后再拉取，不进首屏包
const PurchaseModal = lazyModal(() => import('./components/modals/PurchaseModal.vue'), () => { store.modals.purchase = false })
const AiEnrichModal = lazyModal(() => import('./components/modals/AiEnrichModal.vue'), () => { store.modals.aiEnrich = false; uiStore.aiEnrichTargetBmId = null })
const MessagesModal = lazyModal(() => import('./components/modals/MessagesModal.vue'), () => { uiStore.overlays.messages = false })
const TrashPanel = lazyModal(() => import('./components/modals/TrashPanel.vue'), () => { store.panels.trash = false })
const HistoryPanel = lazyModal(() => import('./components/modals/HistoryPanel.vue'), () => { store.panels.history = false })
const store = useAppStore()
const entService = useEntitlement()
useApp()
useAppLifecycle()
const { handlers } = useAppHandlers()

// E2E 加密状态
const e2e = useE2E()
const e2eStore = useE2EStore()
const cloudSync = useCloudSync()
// 保险柜独立加密状态（私密空间门禁复用，见 useVault）
const vault = useVault()
const vaultStore = useVaultStore()
const uiStore = useUIStore()
const sheet = useActionSheetStore()
const move = useBatchMoveStore()
const sheetReady = onceNeeded(() => !uiStore.isMobile || sheet.visible)
const moveReady = onceNeeded(() => !uiStore.isMobile || move.open)
const linksReady = onceNeeded(() => !uiStore.isMobile || store.overlays.deadLinks)
// 第一次需要时才挂载，关闭后保留草稿和退出过渡。转到桌面时仍会装上宽度调整手柄。
function onceNeeded(needed: () => boolean) {
  const ready = ref(needed())
  if (!ready.value) watch(needed, () => { ready.value = true }, { once: true })
  return ready
}
const detailReady = onceNeeded(() => !uiStore.isMobile || uiStore.panels.detail)
const previewReady = onceNeeded(() => uiStore.modals.quickLook)
const batchReady = onceNeeded(() => uiStore.batchMode)
const dataStore = useDataStore()
const authStore = useAuthStore()
const syncStore = useSyncStore()
const ownerDialog = ref<HTMLDialogElement>()
const ownerBusy = ref(false)
watch(ownerDialog, dialog => dialog?.showModal())
async function retryOwner() {
  if (ownerBusy.value) return
  ownerBusy.value = true
  try {
    if (authStore.user && await cloudSync.ensureLocalOwner()) location.reload()
  } finally { ownerBusy.value = false }
}
async function cancelOwner() {
  // 此时队列仍属于旧账号，不能按新账号清空。
  if (ownerBusy.value) return
  ownerBusy.value = true
  try {
    await authStore.signOut()
    if (!authStore.isLoggedIn) syncStore.ownerBlocked = false
  } finally { ownerBusy.value = false }
}

watch(
  () => authStore.isLoggedIn,
  (logged) => {
    if (!logged) return
    clearGuestShareSaved()
    // 有没付完的订单才加载查单模块（刷新、关页或从支付宝跳回）
    if (safeGetItem('lv_pay_pending') || location.hash.includes('payment_success')) void import('./composables/domain/pendingOrder.js').then(m => m.checkPendingOrderOnStart()).catch(() => {})
  },
  { immediate: true },
)

// 从未登录过的访客没有登录态可恢复，数据一到即可判定：提示与卡片同帧出现，不会把列表往下顶
const authSettled = computed(() => !authStore.loading
  || (dataStore.bookmarks.length > 0 && getDataOwner() === GUEST_OWNER))

// 只提醒从没登录过的访客：退出或登录过期的人云端已有数据，「只存在这个浏览器里」对他们不成立
const guestLocalCount = computed(() =>
  authStore.isLoggedIn || guestSyncDismissedState.value || guestSyncSnoozedState.value || getDataOwner() !== GUEST_OWNER
    ? 0
    : guestSyncReminderCount(dataStore.bookmarks))
const retentionPrompt = computed(() => pickWorkspacePrompt({
  shareMode: !!uiStore.shareMode,
  extPanelActive: extPanelActive.value,
  curSpace: uiStore.curSpace,
  activeView: uiStore.activeView,
  focusedGroupId: uiStore.focusedGroupId,
  isFiltered: !!(uiStore.searchQuery?.trim() || uiStore.activeAttrs.length > 0),
  isLoggedIn: authStore.isLoggedIn,
  startupSettled: authSettled.value && (!authStore.isLoggedIn
    || syncStore.lastSyncAt > 0 || syncStore.syncStatus === 'success' || syncStore.syncStatus === 'error'),
  aiEnabled: uiStore.aiEnabled,
  customCount: countCustomBookmarks(dataStore.bookmarks),
  guestShareSaved: guestShareSavedState.value,
  organizeCount: organizePendingState.value && !organizeRunningState.value ? countUncategorized(dataStore.bookmarks) : 0,
  guestLocalCount: guestLocalCount.value,
  coldImportDismissed: coldImportDismissedState.value,
  touch: uiStore.touchUi,
  // AI 整理进行中不插进来
  webSave: organizeRunningState.value ? 'off' : webSaveGuideStage(),
  webSaveSnoozed: webSaveSnoozedState.value,
}))
useFunnelStats(() => retentionPrompt.value?.kind)
watch(() => retentionPrompt.value?.kind === 'webSave', (shown) => { if (shown) markWebSaveGuideShown() }, { immediate: true })
watch(() => retentionPrompt.value?.kind === 'coldStartImport' || retentionPrompt.value?.kind === 'keepSaving', (v) => { coldImportBannerVisible.value = v }, { immediate: true })

// 访客点「AI 整理」：AI 试用次数记在账号上，先登录，登录弹窗关闭后接着整理；中途取消则作罢、提示保留
let aiOrganizeAfterLogin = false
watch(() => authStore.authModalOpen, (open) => {
  if (open || !aiOrganizeAfterLogin) return
  aiOrganizeAfterLogin = false
  // 本地数据属于另一个账号时登录会换仓重载，不能把旧账号的书签发给新账号的 AI
  if (isSyncAllowedFor(authStore.user?.id)) onRetentionAiOrganize()
})

function onRetentionAiOrganize() {
  if (!authStore.isLoggedIn) {
    aiOrganizeAfterLogin = true
    authStore.authModalOpen = true
    return
  }
  organizeRunningState.value = true
  // 固定说法命中「整理未分类」指令：先出方案卡片，确认后才移动（见 siteIntents.parseInboxIntent）
  uiStore.openAiAssistant(t('retention.aiOrganizePrompt'))
}
watch(() => uiStore.panels.detail, (open) => { if (!open) organizeRunningState.value = false })

function onRetentionDismiss() {
  const kind = retentionPrompt.value?.kind
  if (kind === 'guestShareSync') {
    clearGuestShareSaved()
    dismissGuestSyncPrompt() // 同样是劝登录，拒绝过就不换个说法再问
  } else if (kind === 'aiOrganizeImport') {
    clearOrganizePending()
    snoozeGuestSyncPrompt()
    webSaveSnoozedState.value = true
  } else if (kind === 'webSave') dismissWebSaveGuide()
  else if (kind === 'guestLocalSync') dismissGuestSyncPrompt()
  else if (kind === 'coldStartImport' || kind === 'keepSaving') dismissColdImportPrompt()
}

/**
 * 按需解锁：当 e2eStore.pendingUnlock 数组非空时，弹出解锁弹窗。
 * B-2 修复：改为监听数组长度变化（而非单值），允许多个等待者同时被通知。
 * E1-004：超时 + 异步 chunk 失败时 drain pending(false)，避免 await 永挂。
 * 须在 defineAsyncComponent 之前定义 failPendingUnlock，供 onError 闭包引用。
 */
const PENDING_UNLOCK_TIMEOUT_MS = 60_000
let _pendingUnlockTimer: ReturnType<typeof setTimeout> | null = null

function drainPendingUnlock(ok: boolean) {
  if (_pendingUnlockTimer) {
    clearTimeout(_pendingUnlockTimer)
    _pendingUnlockTimer = null
  }
  const pending = e2eStore.pendingUnlock.splice(0)
  for (const resolve of pending) resolve(ok)
}

function failPendingUnlock(reason: string) {
  if (!e2eStore.pendingUnlock.length && !store.modals.e2eUnlock) return
  store.modals.e2eUnlock = false
  drainPendingUnlock(false)
  toast(reason, false)
}

const E2ESetupModal = defineAsyncComponent(() => import('./components/modals/E2ESetupModal.vue'))
// 设置/重设登录密码：设置面板入口唤起（邮箱验证码 + 新密码）
const SetPasswordModal = defineAsyncComponent(() => import('./components/modals/SetPasswordModal.vue'))
const E2ECanaryConflictModal = defineAsyncComponent(() => import('./components/modals/E2ECanaryConflictModal.vue'))
// E1-004：chunk 加载失败时 drain pendingUnlock，避免 await 永挂
const E2EUnlockModal = defineAsyncComponent({
  loader: () => import('./components/modals/E2EUnlockModal.vue'),
  onError: (_err, _retry, fail) => {
    fail()
    failPendingUnlock(t('appShell.unlockChunkLoadFailed'))
  },
})
const VaultSetupModal = defineAsyncComponent(() => import('./components/modals/VaultSetupModal.vue'))
const VaultUnlockModal = defineAsyncComponent(() => import('./components/modals/VaultUnlockModal.vue'))

// 分享只读态（主应用内）：见 stores/share.ts。
const share = useShareStore()
// 首屏在 setup 阶段同步探测并进入分享态，杜绝首屏渲染常规侧栏/过滤栏与闪烁「暂无书签」
const initialShareRoute = detectShareRoute()
if (initialShareRoute) {
  void share.enter(initialShareRoute)
}
onShareRoute((gid: string) => {
  const currentId = uiStore.shareMode?.id
  const targetId = parseCategoryShareRoute(gid) || gid
  if (currentId !== targetId) {
    void share.enter(gid)
  }
})

onMounted(async () => {
  syncRetentionFromStorage()
  // P1: E2E 改为按需引导 — 不再是「设过主密码就每次启动必解锁」。
  // 仅在保存敏感字段（密码）或编辑已加密书签时弹解锁提示。
  await e2e.checkE2EStatus()
  // 保险柜状态检查（与 E2E 独立）
  await vault.checkVaultStatus()

  // 处理扩展 / share_target 传来的保存请求
  //   - 扩展快捷键/右键菜单: ?ext_save=1&ext_save_url=...&ext_save_title=...
  //   - Web Share Target: ?title=...&text=...&url=...
  // 静默保存 + toast 撤销（否决纯静默方案，保留可逆性）
  // H8：先读参再立刻 replaceState 清 query，避免错误上报泄漏书签内容。
  // E1-001/E1-002：await whenDataReady（loadData+_syncMaps）后再 save，禁止固定 800ms 竞态。
  const params = new URLSearchParams(window.location.search)
  const extSaveUrl = params.get('ext_save_url')
  const shareUrl = params.get('url')
  // 安卓分享到与链时，多数 App 把网址放在 text 里（常夹着标题），url 为空
  const sharedText = extSaveUrl || shareUrl ? '' : (params.get('text') || '').trim()
  const shared = sharedText
    ? parseSharedLink(sharedText) ?? (/^https?:\/\/\S+$/i.test(sharedText) ? { url: sharedText, title: '' } : null)
    : null
  // 宣传页「登录」按钮经 /app?login=1 直开认证弹窗（H8：读参即清 query）
  if (params.get('login') === '1') {
    window.history.replaceState(null, '', window.location.origin + window.location.pathname)
    useAuthStore().authModalOpen = true
  }
  // 宣传页定价区「查看价格并升级」经 /app?upgrade=1 直开购买弹窗（价格与额度由弹窗从 plans 表实时读取；未登录时弹窗自带登录引导）
  if (params.get('upgrade') === '1') {
    window.history.replaceState(null, '', window.location.origin + window.location.pathname)
    useUIStore().openPurchase()
  }
  // ext_save 优先，share_target 次之
  const incomingUrl = extSaveUrl || shareUrl || shared?.url
  if (incomingUrl) {
    const incomingTitle = params.get('ext_save_title') || shared?.title || params.get('title') || ''
    const incomingText = params.get('ext_save_notes') || (shared ? '' : params.get('text')) || ''
    const cleanUrl = window.location.origin + window.location.pathname
    window.history.replaceState(null, '', cleanUrl)
    whenDataReady().then(() => {
      // 写进本机了才算在网页上存成一次
      if (!saveFromExtension(incomingUrl, incomingTitle, incomingText, false, markWebSaved)) markWebSaveReady()
    })
  }
})

watch(() => e2eStore.pendingUnlock.length, (len) => {
  if (len > 0) {
    store.e2eUnlockInitialMode = 'unlock'
    store.modals.e2eUnlock = true
    if (_pendingUnlockTimer) clearTimeout(_pendingUnlockTimer)
    _pendingUnlockTimer = setTimeout(() => {
      _pendingUnlockTimer = null
      failPendingUnlock(t('appShell.unlockTimeout'))
    }, PENDING_UNLOCK_TIMEOUT_MS)
  } else if (_pendingUnlockTimer) {
    clearTimeout(_pendingUnlockTimer)
    _pendingUnlockTimer = null
  }
})

function onE2EUnlocked() {
  store.modals.e2eUnlock = false
  drainPendingUnlock(true)
  // 解锁后 flush：锁定期静默排队等解锁的敏感字段 op（username/notes 等）此时 key 已入内存，
  // 触发一次推送把它们补上云。debouncedSync 内含 autoSync 检查，关闭自动同步时跳过。
  cloudSync.debouncedSync()
}

/** E2E 解锁弹窗关闭/取消 */
function onE2EClose() {
  store.modals.e2eUnlock = false
  drainPendingUnlock(false)
}

/**
 * 保险柜解锁成功：用户正想进私密空间 → 切换数据集到私密空间。
 * 空间切换取代了上一轮「落 curCat 到私密分类」语义（标志位方案已删）。
 */
function onVaultUnlocked() {
  store.modals.vaultUnlock = false
  // 按需解锁（如锁定态下「移入私密空间」）：只交还密钥给等待方，不切入私密空间
  if (vaultStore.hasPendingUnlock()) {
    vaultStore.settlePendingUnlock(true)
    return
  }
  // 仅当当前在主页时切到私密空间（若已解过锁 + 已在私密空间内重复解锁无意义）
  if (uiStore.curSpace === 'main') {
    void dataStore.switchSpace('vault')
  }
}

/** 保险柜解锁弹窗关闭/取消：关 modal，不切空间 */
function onVaultClose() {
  store.modals.vaultUnlock = false
  vaultStore.settlePendingUnlock(false)
}

/**
 * 离开私密空间主动锁保险柜（与 5 分钟超时锁并存）。
 * 监听 uiStore.curSpace：vault → main 时 lockVault()。手动「返回主页」按钮已主动锁，
 * 此 watch 作兜底（如路由/外部逻辑切回主页时仍锁）。
 */
watch(() => uiStore.curSpace, (next, prev) => {
  if (prev === 'vault' && next === 'main' && vaultStore.isVaultUnlocked) vault.lockVault()
})

// 仅已主动开启的设备在进入私密空间、保存后尝试同步。锁定后的变更留待下次进入。
watch(() => [uiStore.curSpace, dataStore._saveCount, vaultStore.isVaultUnlocked], (_, __, cleanup) => {
  if (uiStore.curSpace !== 'vault' || !vaultStore.isVaultUnlocked) return
  const timer = setTimeout(async () => {
    const sync = await import('./composables/domain/vaultSync.js')
    if (sync.vaultConfig.value?.enabled && !sync.vaultConflict.value) await sync.runVaultSync('sync')
  }, 1800)
  cleanup(() => clearTimeout(timer))
})

/**
 * 保险柜超时锁定或可见性后台锁触发时：如果仍在私密空间，自动安全返回主页空间
 */
watch(() => vaultStore.isVaultUnlocked, (unlocked) => {
  if (!unlocked && uiStore.curSpace === 'vault') {
    void dataStore.switchSpace('main')
  }
})
</script>

<style scoped>
/* 分享只读态：加载 / 出错占位（成功态由主站卡片区渲染，无额外样式） */
.share-state {
  display: flex; flex-direction: column; align-items: center; justify-content: center;
  gap: 16px; height: 100%; min-height: 240px;
  color: var(--text-secondary, #888); font-size: 13px;
}
.share-spinner {
  width: 28px; height: 28px; border: 3px solid var(--border, #e5e7eb);
  border-top-color: var(--accent, #3B82F6); border-radius: 50%;
  animation: shareSpin 0.8s linear infinite;
}
@keyframes shareSpin { to { transform: rotate(360deg) } }
.share-state-error p { max-width: 420px; text-align: center; line-height: 1.6; }
.owner-dialog { margin: auto; color: inherit; background: var(--bg, Canvas); padding: 24px; border: 1px solid var(--border); border-radius: 12px; }
.owner-dialog::backdrop { background: var(--bg, Canvas); }
.owner-dialog p { margin-bottom: 16px; }
</style>
