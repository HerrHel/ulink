/**
 * useAppLifecycle — 应用生命周期管理
 * 从 useApp.js 拆分，职责单一：数据加载、UI 恢复、beforeunload 持久化。
 */
import { onMounted, onUnmounted, watch } from 'vue'
import { t, tN } from '../i18n/index.js'
import { toastWithAction } from '../lib/toast.js'
import { downloadFile, dateStamp } from '../lib/download.js'
import { useDataStore, _flushPendingHist } from '../stores/data.js'
import { useUIStore } from '../stores/ui.js'
import { flushSaveAppData, debouncedSaveAppData } from '../stores/app.js'
import { useMentionStore } from '../stores/overlay.js'
import { detectShareRoute } from './domain/useDataShare.js'
import { loadData, saveBeforeUnload, holdBase, isSavingMain, onTabMerged, takeDamageReport } from '../stores/persist.js'

// A4: 分享路由回调，App.vue 注册以接收 share group ID
let _onShareRoute: ((gid: string) => void) | null = null
export function onShareRoute(cb: (gid: string) => void) { _onShareRoute = cb }

// E1 门闩实现见 lib/dataReady；此处 re-export 便于 App 与其它入口使用
export { whenDataReady, isDataHydrated } from '../lib/dataReady.js'
import { markDataReady, isDataHydrated } from '../lib/dataReady.js'
import { useE2EStore } from '../stores/e2e.js'
import { useVaultStore } from '../stores/vault.js'
import { onOtherInstanceLocked, onOtherInstanceSaved } from '../lib/crossInstance.js'
import { getDataOwner, GUEST_OWNER, initDataOwner, isWriteAllowed, requestReload, watchOwnerChanges } from '../lib/dataOwner.js'
import { restoreDirty, currentDirty } from '../stores/dirtyPersist.js'
import { loadOptionalChunk } from '../lib/chunkLoadRecovery.js'
import { useSyncStore } from '../stores/sync.js'

// D2: Web Share Target 与扩展保存请求统一由 App.vue:saveFromExtension 处理（带 favicon + 撤销 toast + 统计）。
// 历史上的 _handleShareTarget 在此处同步 addBookmark，但 App.vue 的 onMounted 又会 800ms 后
// 调 saveFromExtension 读同一个 `url` 参数再添加一次——两者职责重叠且 _handleShareTarget 清理的是
// 不存在的 `share` 参数（manifest 产生的是 url/title/text），拦不住第二条路径，致同一 URL 产生重复书签。
// 删除由 saveFromExtension 单路径处理，消除重复且获得 favicon + 可撤销。

import { useAuth } from './domain/useAuth.js'
import { useEntitlement } from './domain/useEntitlement.js'
import { useCloudSync } from './domain/useCloudSync.js'
import { prepareSession } from './domain/prepareSession.js'
import { recordActiveDay } from '../lib/activeDay.js'
import { useMessagesStore } from '../stores/messages.js'
import { updateCardTagsOverflow, initCardTags, destroyCardTags } from './ui/useUI.js'
import { captureNavState } from './interaction/navState.js'

let _reloadRetryTimer: ReturnType<typeof setTimeout> | null = null
const RELOAD_RETRY_MS = 800
let readingOther = false
let readAgain = false
function retryRead(delay = RELOAD_RETRY_MS) {
  if (_reloadRetryTimer !== null) clearTimeout(_reloadRetryTimer)
  _reloadRetryTimer = setTimeout(() => { void reloadFromOtherInstance() }, delay)
}
/**
 * 本页保存时与别的标签页合并过。未登录时重新载入要带上对方的待同步标记，免得下次保存弄丢、
 * 以后登录漏推；已登录时对方很快会自己入队上传，本页接管反而会把同一条误判成冲突。
 */
let _merged = false

/**
 * 其他实例落盘后从 IDB 重新载入主页数据。
 * 本实例「忙」时（有未落盘的编辑 / 正在云同步 / 不在主页空间 / 分享只读态）不重载，稍后重试：
 * - 有未落盘编辑时强行重载会丢掉本实例的修改；等它落盘后对方会收到通知再对齐。
 *   两个实例在同一个 300ms 防抖窗口内同时改动仍是「后写者为准」，这是整份快照存储的固有限制。
 */
export async function reloadFromOtherInstance(): Promise<void> {
  if (_reloadRetryTimer) { clearTimeout(_reloadRetryTimer); _reloadRetryTimer = null }
  if (readingOther) {
    readAgain = true
    return
  }
  if (!isDataHydrated()) return
  // 对方实例已按账号换仓：本实例内存是上一个账号的数据，直接整页重载（而不是把新账号的
  // 数据载进一个仍以旧账号身份运行的实例）
  if (!isWriteAllowed()) { requestReload(); return }
  const ds = useDataStore()
  const ui = useUIStore()
  if (ui.shareMode || ui.curSpace !== 'main') return
  if (ds._saveTimer || isSavingMain() || useSyncStore().syncStatus === 'syncing') {
    retryRead()
    return
  }
  // 一次只读一份快照。读取期间收到的任意多条通知，只需再取一次最新数据。
  const undoBase = holdBase()
  const saves = ds._saveCount
  readingOther = true
  let loaded: Awaited<ReturnType<typeof loadData>>
  try {
    loaded = await loadData('main')
  } catch (error) {
    undoBase()
    console.warn('[crossInstance] 读取失败，保留当前数据', error)
    return
  } finally {
    readingOther = false
    if (readAgain) {
      readAgain = false
      retryRead(0)
    }
  }
  if (!isWriteAllowed()) { undoBase(); requestReload(); return }
  if (ui.curSpace !== 'main' || ui.shareMode || !isDataHydrated()) { undoBase(); return }
  if (ds._saveTimer || isSavingMain() || saves !== ds._saveCount || useSyncStore().syncStatus === 'syncing') {
    undoBase()
    retryRead()
    return
  }
  if (_reloadRetryTimer !== null) { undoBase(); return }
  ds.categories = loaded.categories
  ds.bookmarks = loaded.bookmarks
  ds.customAttributes = loaded.customAttributes
  ds.siblingGroups = loaded.siblingGroups
  ds._syncMaps()
  ds._restoreDeletedGroupMemberships()
  ds._restoreDeletedAttrMemberships()
  if (_merged && !useAuth().isLoggedIn) restoreDirty(ds, loaded)
  _merged = false
}

/** 启动时读到损坏数据：告诉用户，并给一个下载原始内容的按钮 */
function notifyDataDamage(): void {
  const d = takeDamageReport()
  if (!d) return
  const n = d.dropped + d.repaired
  toastWithAction(n ? tN('msg.dataDamaged', n) : t('msg.dataUnreadable'), t('msg.dataDamagedDownload'),
    () => downloadFile(`ulink-damaged-${dateStamp()}.json`, d.raw, 'application/json'), 30000)
}

export function useAppLifecycle() {
  const ds = useDataStore()
  const ui = useUIStore()
  const cleanups: Array<() => void> = []

  onMounted(async () => {
    const onImgErr = (e: Event) => { if ((e.target as HTMLElement).tagName === 'IMG') (e.target as HTMLElement).classList.add('img-error') }
    document.addEventListener('error', onImgErr, true)
    cleanups.push(() => document.removeEventListener('error', onImgErr, true))

    if (history.scrollRestoration) history.scrollRestoration = 'manual'

    // IDB 权威数据源，localStorage 回退（loadData 内部处理）
    // 账号分仓：迁移归属、从中断的换仓恢复、锁定本实例归属——必须早于任何读取本地数据
    try { await initDataOwner() } catch (e) { console.warn('[LinkVault] data owner init failed:', e) }
    cleanups.push(watchOwnerChanges())
    try {
      const loaded = await loadData('main', true)
      ds.categories = loaded.categories
      ds.bookmarks = loaded.bookmarks
      ds.customAttributes = loaded.customAttributes
      ds.siblingGroups = loaded.siblingGroups
      ds._syncMaps()
      // 跨会话恢复软删书签的组归属映射，否则回收站 restore 永远丢组关系（DATA-2）
      ds._restoreDeletedGroupMemberships()
      ds._restoreDeletedAttrMemberships()
      // 未登录期间的离线修改：待同步标记在上次会话已落盘，并回内存等登录后补推
      restoreDirty(ds, loaded)
    } finally {
      // 无论 load 成败都放行扩展保存门闩，避免永久挂起
      markDataReady()
    }
    notifyDataDamage()
    ui.restoreUIState()
    // A4/C3: 检测公开分享路由（#share/<id>）
    const shareGid = detectShareRoute()
    if (shareGid) {
      _onShareRoute?.(shareGid)
    } else {
      // 双入口配套：给库补官网落地页书签（幂等，见 dataActionsBookmarks.ensureOfficialSiteBookmark）。
      // 分享态跳过——访问 /s/* 是看别人的组，不该写自己的库（_denyWrite 亦兜底）。
      const changed = ds.ensureOfficialSiteBookmark()
      const groupAttrChanged = ds.ensureGroupAttribute()
      if (changed || groupAttrChanged) {
        debouncedSaveAppData()
      }
    }

    updateCardTagsOverflow()

    // 初始化认证 & 云同步
    const auth = useAuth()
    await auth.init()
    const sync = useCloudSync()

    const bootstrapSignedInSession = async () => {
      const current = await prepareSession(auth, sync, 'restore')
      if (!current?.()) return
      void useEntitlement().refresh().catch(() => {})
      void auth.refreshProfile().catch(() => {})
      // 首次拉取要先于实时订阅启动，离线时页面仍可使用。
      sync.initialSync()
        .then(async () => {
          // 归属不明的本机数据很少见，用到才加载；没加载到就下次启动再问
          const stash = current() ? await loadOptionalChunk(() => import('./domain/useAccountStash.js')).catch(() => null) : null
          if (stash && current()) await stash.promptAmbiguousStashes()
        })
        .catch((e: Error) => console.warn('[LinkVault] Cloud sync failed:', e.message))
    }

    if (auth.isLoggedIn) {
      await bootstrapSignedInSession()
    }
    sync.initOnlineListener()
    const onAiSyncSchedule = () => {
      void import('./domain/useAiSync.js').then((m) => m.scheduleAiSync()).catch(() => {})
    }
    window.addEventListener('ulink:ai-sync-schedule', onAiSyncSchedule)
    cleanups.push(() => window.removeEventListener('ulink:ai-sync-schedule', onAiSyncSchedule))

    // 休眠唤醒 / 恢复联网 / 切回前台时主动续期，并补救启动阶段因离线失败的登录态
    cleanups.push(
      registerAuthRecoverListeners({
        auth,
        ui,
        bootstrapSignedInSession,
        subscribeRealtime: () => { if (!useSyncStore().ownerBlocked) sync.subscribeRealtime() },
      }),
    )

    // 本机是否已被其他设备退出（lib/deviceGuard.ts，用到才加载）。从没登录过的访客不加载；
    // 已退出登录的也要核对：本机数据还在，对方可能要求了清除
    let guarding = false
    const guardDevice = () => {
      if (guarding) return
      guarding = true
      void loadOptionalChunk(() => import('../lib/deviceGuard.js'))
        .then((m) => { cleanups.push(m.startDeviceGuard()) })
        .catch(() => { guarding = false })
    }
    if (auth.isLoggedIn || getDataOwner() !== GUEST_OWNER) guardDevice()
    cleanups.push(watch(() => auth.isLoggedIn, (on) => { if (on) guardDevice() }))
    try {
      if (sessionStorage.getItem('ulink_device_left')) void import('../lib/deviceLeave.js').then((m) => m.showLeftNotice()).catch(() => {})
    } catch { /* 只影响提示 */ }

    // 数据变更后自动触发云同步（从 app.ts save() 解耦过来的横切关注点）
    const syncWatch = watch(() => ds._saveCount, () => {
      try { useCloudSync().debouncedSync() } catch (_) { /* 未登录时忽略 */ }
    })
    cleanups.push(() => syncWatch())

    const keepSnapshot = () => {
      try {
        saveBeforeUnload(ds._dataSnapshot(), useUIStore().curSpace, currentDirty(ds), !!ds._saveTimer)
      } catch (_) { /* ignore */ }
    }
    // E1-003：beforeunload 同步写 localStorage 兜底；visibility hidden 链式 await flush
    const flushAndSave = () => {
      // 同步 localStorage 快照（关页时浏览器可完成同步写，难等 IDB）
      // 必须按当前空间写对应 key：私密空间数据绝不能落到主页 linkvault_v2，
      // 否则主页 IDB 读取失败回退 LS 时会把私密内容回填进主页库（空间隔离破坏）。
      keepSnapshot()
      void flushSaveAppData()
    }
    const onSaveUI = () => ui.saveUIState()
    const onClearSel = () => window.getSelection()?.removeAllRanges()
    // 手机浏览器可能只有 pagehide。两个事件连发时避免重复序列化整库。
    let hiddenSaveCount: number | undefined
    const onPageHide = () => {
      if (hiddenSaveCount === ds._saveCount && !ds._saveTimer && !isSavingMain()) return
      hiddenSaveCount = ds._saveCount
      flushAndSave()
      onSaveUI()
    }
    const onPageShow = () => { hiddenSaveCount = undefined }
    const onVisibilityChange = () => {
      if (document.visibilityState === 'hidden') onPageHide()
      else onPageShow()
    }
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('pageshow', onPageShow)
    window.addEventListener('beforeunload', flushAndSave)
    window.addEventListener('beforeunload', onSaveUI)
    window.addEventListener('beforeunload', onClearSel as EventListener)
    document.addEventListener('visibilitychange', onVisibilityChange)
    cleanups.push(() => {
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('pageshow', onPageShow)
      window.removeEventListener('beforeunload', flushAndSave)
      window.removeEventListener('beforeunload', onSaveUI)
      window.removeEventListener('beforeunload', onClearSel as EventListener)
      document.removeEventListener('visibilitychange', onVisibilityChange)
    })

    // 同浏览器其他实例（另一个标签页 / 扩展侧边栏）落盘后，本实例空闲时从 IDB 重新载入，
    // 避免两边各持旧内存快照、后保存的一方把对方刚写的内容整份覆盖（见 lib/crossInstance.ts）。
    cleanups.push(onTabMerged(() => { _merged = true; void reloadFromOtherInstance() }))
    cleanups.push(onOtherInstanceSaved(() => { void reloadFromOtherInstance() }))
    cleanups.push(onOtherInstanceLocked((target) => {
      if (target === 'e2e') useE2EStore().lock()
      else useVaultStore().lock()
    }))

    initCardTags()
    useMentionStore().hide()
    if (history.replaceState) history.replaceState(captureNavState(), '')
  })

  onUnmounted(() => {
    if (_reloadRetryTimer !== null) clearTimeout(_reloadRetryTimer)
    _reloadRetryTimer = null
    cleanups.forEach(fn => fn())
    cleanups.length = 0
    destroyCardTags()
    try { useCloudSync().destroyOnlineListener() } catch (_) { /* ignore */ }
  })
}

export interface AuthRecoverListenerDeps {
  auth: {
    readonly isLoggedIn: boolean
    readonly user?: { id: string } | null
    readonly authModalOpen: boolean
    /** 登录组件没下载到：登录态未知，需要定时重试 */
    readonly sdkUnavailable?: boolean
    ensureFreshSession?: () => Promise<boolean>
    /** 取其他设备改过的昵称 / 头像（自带间隔限制） */
    refreshProfile?: () => Promise<void>
  }
  ui: {
    readonly shareMode: unknown
  }
  bootstrapSignedInSession: () => Promise<void>
  subscribeRealtime: () => void
}

/** 登录组件加载失败后的重试间隔 */
export const SDK_RETRY_MS = 20_000

/**
 * 监听联网恢复（online）与切回前台（visibilitychange），驱动认证静默续期；
 * 若原本因启动断网处于未登录且本次成功接回会话，补跑登录后置引导与实时同步订阅。
 */
export function registerAuthRecoverListeners(deps: AuthRecoverListenerDeps): () => void {
  const { auth, ui, bootstrapSignedInSession, subscribeRealtime } = deps
  let recoverBootstrapping = false
  let retryTimer: ReturnType<typeof setTimeout> | null = null
  // 弱网下登录组件没下载到时不会有 online 事件，定时补一次，免得已登录用户一直停在未登录
  const scheduleRetry = () => {
    if (retryTimer) clearTimeout(retryTimer)
    retryTimer = auth.sdkUnavailable ? setTimeout(onAuthRecoverTrigger, SDK_RETRY_MS) : null
  }
  let disposed = false
  // 两个窗口并排时切换不触发 visibilitychange，另听 focus
  let profileTimer: ReturnType<typeof setTimeout> | undefined
  const onFocus = () => {
    if (profileTimer !== undefined || disposed || !auth.isLoggedIn) return
    // focus 和 visibilitychange 常连发。给首帧让路，不推迟会话续期与同步。
    profileTimer = setTimeout(() => {
      profileTimer = undefined
      if (disposed || !auth.isLoggedIn || document.visibilityState === 'hidden' || navigator.onLine === false) return
      void auth.refreshProfile?.().catch(() => {})
      if (!ui.shareMode) {
        void recordActiveDay(auth.user?.id)
        void useMessagesStore().refresh(auth.user?.id)
      }
    }, 100)
  }
  const onAuthRecoverTrigger = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return
    if (typeof auth.ensureFreshSession !== 'function') return
    if (disposed || recoverBootstrapping) return
    const wasLoggedIn = auth.isLoggedIn
    recoverBootstrapping = true
    void auth.ensureFreshSession().then(async (recovered) => {
      if (!disposed) onFocus()
      if (
        recovered &&
        !wasLoggedIn &&
        auth.isLoggedIn &&
        !auth.authModalOpen &&
        !ui.shareMode &&
        !disposed
      ) {
        const session = auth.user?.id
        await bootstrapSignedInSession()
        if (!disposed && auth.isLoggedIn && auth.user?.id === session && !ui.shareMode) subscribeRealtime()
      }
    }).catch(() => {}).finally(() => {
      recoverBootstrapping = false
      if (!disposed) scheduleRetry()
    })
  }
  scheduleRetry()
  window.addEventListener('online', onAuthRecoverTrigger)
  window.addEventListener('focus', onFocus)
  document.addEventListener('visibilitychange', onAuthRecoverTrigger)
  return () => {
    if (retryTimer) clearTimeout(retryTimer)
    disposed = true
    clearTimeout(profileTimer)
    window.removeEventListener('online', onAuthRecoverTrigger)
    window.removeEventListener('focus', onFocus)
    document.removeEventListener('visibilitychange', onAuthRecoverTrigger)
  }
}
