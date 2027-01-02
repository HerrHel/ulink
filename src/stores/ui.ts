/**
 * ui.ts — UI 状态 Store
 * 职责：管理所有运行时 UI 状态（视图、面板、模态框、拖拽上下文等）
 * 从 app.js 拆分而来
 */
import { defineStore } from 'pinia'
import { CAT_ALL, UI_STATE_KEY } from '../config/constants.js'
import { useDataStore } from './data.js'
import { isMobile, hasFinePointer } from '../utils.js'
import { safeGetItem, safeSetItem, safeJsonParse } from '../lib/storageSafe.js'
import { clampHistoryMax } from '../lib/historyMax.js'
import type { AttachedMediaFile } from '../lib/ai/attachmentHelper.js'
import {
  K_THEME_MODE,
  K_THEME_STYLE,
  getActiveTheme,
  setTheme as _setTheme,
  toggleTheme as _toggleTheme,
  toggleAutoTheme as _toggleAutoTheme,
  type ThemeTransitionTrigger,
} from '../lib/theme.js'

// ── 严格字面量类型 ──
export type ThemeStyle = 'premium' | 'comfortable'

/** 排序模式（与 SettingsPanel 的 sortModes、_sortItems 一致） */
export type SortMode = 'order' | 'title' | 'dateDesc' | 'dateAsc' | 'useCount'

/** 排序方向 */
export type SortDir = 'asc' | 'desc'

/** 布局模式：grid 大宫格 / list 列表 / mini-grid 小宫格 */
export type LayoutMode = 'grid' | 'list' | 'mini-grid'

/** 数据空间：主页（公共数据集） / vault（私密空间独立数据集）。门禁由 vault 密钥层守。 */
export type Space = 'main' | 'vault'

/** E2EUnlockModal 初始模式透传槽（非 modal flag，仅用于打开时指定初始 mode）；bind = 补绑恢复密钥，recover = 用旧主密码找回内容 */
export type E2EUnlockInitialMode = 'unlock' | 'reset' | 'changePw' | 'bind' | 'recover'

/** 拖拽附加到 AI 对话框的卡片/笔记/分类引用 */
export interface AiAttachedCardRef {
  type: 'bm' | 'group' | 'cat'
  id: string
}

/**
 * 主应用内「分享只读态」。非空 = 正在看他人公开分享的内容：
 * - kind 'group'    → 组分享，主应用呈聚焦组形态（大组卡 + 只读笔记）
 * - kind 'category' → 分类分享，主应用呈选中某分类形态（卡片网格）
 *
 * 只读锁的唯一判据：data.ts 的 mutation 与 app.ts 的 save() 都据此拒写，
 * 防止他人的分享内容被写进访问者的本地库或推上其云空间。
 * 纯运行时状态，不进 UI_STATE_KEY（刷新后由 URL 重新判定，见 useAppLifecycle）。
 */
export interface ShareModeState {
  kind: 'group' | 'category'
  /** 组分享 = 组 id；分类分享 = public_category_shares.share_id */
  id: string
}

interface ModalState {
  bookmark: boolean
  category: boolean
  attribute: boolean
  groupEdit: boolean
  e2eSetup: boolean
  e2eUnlock: boolean
  e2eCanaryConflict: boolean
  /** e2eCanaryConflict 的形态：true=其他设备改过主密码（跟随迁移向导）；false=多设备各设各的（统一/保留） */
  e2eCanaryConflictUpgraded: boolean
  vaultSetup: boolean
  vaultUnlock: boolean
  share: boolean
  aiEnrich: boolean
  quickLook: boolean
  /** 设置/重设登录密码（邮箱验证码 + 新密码），从设置面板唤起 */
  setPassword: boolean
  purchase: boolean
}

interface PanelState {
  settings: boolean
  detail: boolean
  trash: boolean
  history: boolean
  rail: boolean
  shortcutHelp: boolean
}

interface OverlayState {
  addPopover: boolean    // addBmPopoverOpen
  deadLinks: boolean     // deadLinksPopoverOpen
  /** A4-007：反馈弹窗纳入 overlays，支持 Esc / popstate */
  feedback: boolean
  /** 信箱（回信 + 版本更新）：true 为列表，字符串为正在看的那封的编号 */
  messages: boolean | string
}

export interface UIState {
  curCat: string
  isMobile: boolean
  /** 主要输入设备是鼠标 / 触控板（见 utils.hasFinePointer）；与 isMobile 一起决定交互方式 */
  finePointer: boolean
  sortMode: SortMode
  sortDir: SortDir
  layoutMode: LayoutMode
  groupsOnTop: boolean
  searchQuery: string
  /** 搜索时只看当前分类；默认搜全部书签，清空搜索词后复位 */
  searchInCat: boolean
  focusedGroupId: string | null
  /** 分享只读态（null = 正常模式）。详见 ShareModeState 注释。 */
  shareMode: ShareModeState | null
  /** 购买弹窗打开时优先选中的周期（续费提醒推荐年付用）；null = 按当前套餐 / 默认逻辑 */
  purchasePreferCycle: 'yearly' | null
  batchMode: boolean
  batchSelected: string[]
  activeAttrs: string[]
  excludedAttrs: string[]
  detailCards: string[]
  /** 本地端侧自然语言语义检索服务开关（默认开启） */
  semanticSearchEnabled: boolean
  /** AI 智能提取与信息补齐服务开关（默认开启） */
  smartFillEnabled: boolean
  /** AI 功能总开关（默认开启）：关闭后不发起任何 AI 请求，产品作为纯本地工具运行 */
  aiEnabled: boolean
  /** AI 预填模仿用户自己的备注写法（默认开启）：读取由 lib/ai/styleSamples.isAiStyleAdaptEnabled 直接从 UI_STATE_KEY 取 */
  aiStyleAdapt: boolean
  /** AI 对话主干与个人记忆多端同步开关（默认开启，私密空间内容除外） */
  aiCloudSync: boolean
  /** 左侧分类栏顶部 AI 对话入口开关（默认开启，设置中可关闭） */
  aiRailEnabled: boolean
  /** 主区域当前视图：bookmarks 书签列表 / ai 沉浸式对话工作区 */
  activeView: 'bookmarks' | 'ai'
  /** 触发开启新对话的序号信号（非持久化，单调递增；消费方只关心「变了」） */
  aiNewChatTrigger: number
  editingId: string | null
  /** 当前数据空间：main = 主页公共数据集；vault = 私密空间独立数据集 */
  curSpace: Space
  /** E2EUnlockModal 打开时初始模式（'unlock' | 'reset' | 'changePw'），非持久化 */
  e2eUnlockInitialMode: E2EUnlockInitialMode
  themeMode: 'auto' | 'manual'
  themeColor: 'light' | 'dark'
  themeStyle: ThemeStyle
  historyItemId: string
  historyItemType: 'bookmark' | 'group'
  settingsInitialTab: string
  /** 非空 = 反馈弹窗以「申请退款」形态打开，值为订单号；弹窗打开时取走并清空 */
  refundOrderId: string
  settingsMobileSubPage: string | null
  historyMax: number
  addToGid: string | null
  _addPopoverTrigger: { top: number; left: number; width: number } | null
  saveToGroup: string | null
  ctxGid: string | null
  ctxCard: HTMLElement | null
  editingGeId: string | null
  lastFocusedEl: HTMLElement | null
  lpFired: boolean
  _prevLayoutMode: LayoutMode | null
  _preferredLayoutMode: LayoutMode | null
  /** 移动端记住的布局（list/mini-grid），移动端不可用 grid */
  _mobileLayoutMode: 'list' | 'mini-grid'
  /**
   * 列表模式展开/收起的 id 集合（含书签与组 id）。
   * 纯 UI 态：仅进 UI_STATE_KEY，不写数据层、不参与 saveAppData/云同步。
   * 历史：isExpanded 曾存 Bookmark/SiblingGroup 数据字段，展开=updateBookmark/updateGroup
   * 触发脏标记+updatedAt+同步队列，已迁移至此（存量数据在 restoreUIState 一次性读入）。
   */
  expandedIds: string[]
  shareModalTarget: { type: 'group' | 'category'; id: string } | null
  aiEnrichTargetBmId: string | null
  aiAssistantInitialQuery: string
  quickLookBmId: string | null
  quickLookHistory: string[]
  isDraggingCard: boolean
  /** 每加一次，暂存搁架收起一次（Esc 用；是否收起由搁架自己保存） */
  stagingCollapseSeq: number
  /** 拖拽附加到 AI 对话框的卡片列表 */
  aiAttachedCards: AiAttachedCardRef[]
  /** 添加或粘贴附加到 AI 对话框的文件/图片/视频列表 */
  aiAttachedFiles: AttachedMediaFile[]

  // 分组状态
  modals: ModalState
  panels: PanelState
  overlays: OverlayState
}

export const useUIStore = defineStore('ui', {
  state: (): UIState => {
    const mobile = isMobile()
    return {
      curCat: CAT_ALL,
      isMobile: mobile,
      finePointer: hasFinePointer(),
      sortMode: 'order',
      sortDir: 'desc',
      groupsOnTop: true,
      // 电脑端默认宫格模式（grid），手机移动端直接列表模式（list），实现首屏零闪烁无缝体验
      layoutMode: mobile ? 'list' : 'grid',
      searchQuery: '',
      searchInCat: false,
      focusedGroupId: null,
      shareMode: null,
      purchasePreferCycle: null,
      batchMode: false,
      batchSelected: [],
      activeAttrs: [],
      excludedAttrs: [],
      detailCards: [],
      semanticSearchEnabled: true,
      smartFillEnabled: true,
      aiEnabled: true,
      aiStyleAdapt: true,
      aiCloudSync: true,
      aiRailEnabled: true,
      activeView: 'bookmarks',
      aiNewChatTrigger: 0,
      editingId: null,
      curSpace: 'main' as Space,
      e2eUnlockInitialMode: 'unlock' as E2EUnlockInitialMode,
      // D1-004：默认 manual，与 theme.ts 缺省 lv_themeMode 一致
      themeMode: 'manual',
      themeColor: getActiveTheme(),
      themeStyle: 'premium',
      historyItemId: '',
      historyItemType: 'bookmark',
      settingsInitialTab: '',
      refundOrderId: '',
      settingsMobileSubPage: null,
      historyMax: 10,
      modals: {
        bookmark: false,
        category: false,
        attribute: false,
        groupEdit: false,
        e2eSetup: false,
        e2eUnlock: false,
        e2eCanaryConflict: false,
        e2eCanaryConflictUpgraded: false,
        vaultSetup: false,
        vaultUnlock: false,
        share: false,
        aiEnrich: false,
        quickLook: false,
        setPassword: false,
        purchase: false,
      },
      panels: {
        settings: false,
        detail: false,
        trash: false,
        history: false,
        rail: false,
        shortcutHelp: false,
      },
      overlays: {
        addPopover: false,
        deadLinks: false,
        feedback: false,
        messages: false,
      },
      addToGid: null,
      _addPopoverTrigger: null,
      saveToGroup: null,
      ctxGid: null,
      ctxCard: null,
      editingGeId: null,
      lastFocusedEl: null,
      lpFired: false,
      _prevLayoutMode: null,
      _preferredLayoutMode: null,
      _mobileLayoutMode: 'list',
      expandedIds: [],
      shareModalTarget: null,
      aiEnrichTargetBmId: null,
      aiAssistantInitialQuery: '',
      quickLookBmId: null,
      quickLookHistory: [] as string[],
      isDraggingCard: false,
      stagingCollapseSeq: 0,
      aiAttachedCards: [] as AiAttachedCardRef[],
      aiAttachedFiles: [] as AttachedMediaFile[],
    }
  },

  getters: {
    /** 触屏交互：窄屏且没有鼠标。布局仍看 isMobile，交互（右键/长按、拖拽、键盘导航）看这里 */
    touchUi: (state): boolean => state.isMobile && !state.finePointer,
    // 每轮选择变更只构建一次，卡片渲染和全选判定共用。
    batchSelection: (state): Set<string> => new Set(state.batchSelected),
  },

  actions: {
    /** 附加卡片/笔记/分类到 AI 对话上下文（如拖拽投掷），自动呼起侧边栏 */
    attachCardToAi(type: 'bm' | 'group' | 'cat', id: string) {
      if (this.activeView !== 'ai') {
        this.panels.detail = true
      }
      const rawId = id.replace(/^group:/, '')
      if (!this.aiAttachedCards.some((c) => c.type === type && c.id === rawId)) {
        this.aiAttachedCards.push({ type, id: rawId })
      }
    },

    /** 从 AI 对话上下文中移除指定卡片 */
    removeAiAttachedCard(id: string) {
      const rawId = id.replace(/^group:/, '')
      const idx = this.aiAttachedCards.findIndex((c) => c.id === rawId)
      if (idx > -1) {
        this.aiAttachedCards.splice(idx, 1)
      }
    },

    /** 清空 AI 对话关联的所有卡片 */
    clearAiAttachedCards() {
      this.aiAttachedCards.splice(0)
    },

    /** 添加文件/图片/视频到 AI 对话框附件槽位，自动展开侧边栏 */
    attachFileToAi(file: AttachedMediaFile) {
      if (this.activeView !== 'ai') {
        this.panels.detail = true
      }
      if (!this.aiAttachedFiles.some((f) => f.id === file.id)) {
        this.aiAttachedFiles.push(file)
      }
    },

    /** 从 AI 对话框中移除指定附件文件 */
    removeAiAttachedFile(id: string) {
      const idx = this.aiAttachedFiles.findIndex((f) => f.id === id)
      if (idx > -1) {
        this.aiAttachedFiles.splice(idx, 1)
      }
    },

    /** 清空 AI 对话关联的所有附件文件 */
    clearAiAttachedFiles() {
      this.aiAttachedFiles.splice(0)
    },

    /** 打开书签/子书签速览浮层（QuickLook），如果在已打开状态下查看新卡片（如子书签），自动记录历史以便层级返回 */
    openQuickLook(bmId: string) {
      if (!bmId) return
      if (this.modals.quickLook && this.quickLookBmId && this.quickLookBmId !== bmId) {
        if (!this.quickLookHistory) this.quickLookHistory = []
        this.quickLookHistory.push(this.quickLookBmId)
        if (this.quickLookHistory.length > 50) this.quickLookHistory.shift()
      }
      this.quickLookBmId = bmId
      this.modals.quickLook = true
    },

    /** 从子书签/多级速览返回上一级卡片 */
    goBackQuickLook(): boolean {
      if (this.quickLookHistory && this.quickLookHistory.length > 0) {
        const prevId = this.quickLookHistory.pop()!
        this.quickLookBmId = prevId
        return true
      }
      return false
    },

    /** 关闭书签速览浮层并清空历史栈 */
    closeQuickLook() {
      this.modals.quickLook = false
      this.quickLookBmId = null
      this.quickLookHistory = []
    },

    /** 打开侧边栏 AI 助手并可选预填执行指令 */
    openAiAssistant(query = '') {
      this.panels.detail = true
      if (query) {
        this.aiAssistantInitialQuery = query
      }
    },

    /** 切换为主工作区沉浸式 AI 对话视图 */
    switchToAiView(triggerNewChat = false) {
      this.activeView = 'ai'
      this.focusedGroupId = null
      this.panels.detail = false
      if (triggerNewChat) {
        // 单调递增而不是 Date.now()：同一毫秒内连点两次「新对话」会拿到相同
        // 时间戳，watch 认为值没变、第二次触发被吞掉（审计 #21）。
        this.aiNewChatTrigger += 1
      }
      if (this.isMobile) this.panels.rail = false
    },

    /** 显式开启 AI 新对话 */
    triggerAiNewChat() {
      this.activeView = 'ai'
      this.focusedGroupId = null
      this.panels.detail = false
      // 同上：序号自增，保证每次触发都是可观测的新值
      this.aiNewChatTrigger += 1
      if (this.isMobile) this.panels.rail = false
    },

    /** 切换回传统书签分类列表视图 */
    switchToBookmarksView(catId?: string) {
      this.activeView = 'bookmarks'
      if (catId) {
        this.curCat = catId
        // 搜索中点分类：就是想在这个分类里找（点的是当前分类时 curCat 不变，靠这里生效）
        this.searchInCat = !!this.searchQuery.trim() && catId !== CAT_ALL
      }
      if (this.isMobile) this.panels.rail = false
    },

    /** 打开会员升级/续费弹窗；opts.preferCycle 指定优先选中的周期（续费提醒推荐年付） */
    openPurchase(opts: { preferCycle?: 'yearly' } = {}) {
      this.purchasePreferCycle = opts.preferCycle ?? null
      this.modals.purchase = true
    },
    /** 打开存量书签主动补齐对比窗 */
    openAiEnrich(bmId: string) {
      this.aiEnrichTargetBmId = bmId
      this.modals.aiEnrich = true
    },
    /** 全选批量模式下的所有项 */
    selectAllBatch() {
      const ds = useDataStore()
      // A4-004：仅顶层可见卡 + 组；子书签由删除/移动路径 collectSubIds 显式展开
      this.batchSelected = [
        ...ds.filteredBookmarks.filter(b => !b.parentId).map(b => b.id),
        ...ds.filteredGroups.map(g => 'group:' + g.id)
      ]
    },

    // ── 列表模式展开/收起（纯 UI 态，零数据副作用）──
    /** 切换列表模式展开态（书签/组 id 统一存放，不写数据层） */
    toggleExpanded(id: string) {
      const idx = this.expandedIds.indexOf(id)
      if (idx > -1) this.expandedIds.splice(idx, 1)
      else this.expandedIds.push(id)
    },
    /** 收起全部（列表模式顶部操作预留） */
    collapseAllExpanded() {
      this.expandedIds.splice(0)
    },
    /** 存量迁移：数据层 isExpanded=true 一次性读入 expandedIds（restoreUIState 内调用，不写回） */
    _migrateLegacyExpanded() {
      const ds = useDataStore()
      const ids: string[] = []
      for (const b of ds.bookmarks) if (b.isExpanded) ids.push(b.id)
      for (const g of ds.siblingGroups) if (g.isExpanded) ids.push(g.id)
      if (ids.length) this.expandedIds = Array.from(new Set(ids))
    },

    setFinePointer(value: boolean) {
      this.finePointer = value
    },

    setMobile(value: boolean) {
      if (this.isMobile === value) {
        // 同值早退前做一致性守护：若处于移动端且当前为 grid，必须确保降级
        if (value && this.layoutMode === 'grid') {
          this.layoutMode = this._mobileLayoutMode
        }
        return
      }
      this.isMobile = value
      // 同步 <html> class，供 CSS 区分真移动端 vs 窄窗口 PC
      if (typeof document !== 'undefined') {
        document.documentElement.classList.toggle('is-mobile', value)
      }
      if (value) {
        // 进移动端：grid 不可用，统一降级到移动端布局（list/mini-grid）
        if (!this._preferredLayoutMode) this._preferredLayoutMode = this.layoutMode
        if (this.layoutMode === 'list' || this.layoutMode === 'mini-grid') {
          this._mobileLayoutMode = this.layoutMode
        }
        this.layoutMode = this._mobileLayoutMode
      } else {
        // 切回 PC：grid 在移动端被降级，此处恢复用户 PC 偏好
        if (this._preferredLayoutMode) {
          this.layoutMode = this._preferredLayoutMode
          this._preferredLayoutMode = null
        } else if (this.layoutMode === 'mini-grid') {
          // 兜底：PC 端默认 grid
          this.layoutMode = 'grid'
        }
      }
    },

    // ─── UI 状态持久化 ───
    saveUIState() {
      // 分享只读态下严禁持久化 UI 状态，避免把被分享的分类/聚焦组覆盖写进本机本地存储
      if (this.shareMode) return
      try {
        const ds = useDataStore()
        const s = {
          curCat: this.curCat,
          focusedGroupId: this.focusedGroupId || null,
          activeAttrs: this.activeAttrs.slice(),
          excludedAttrs: this.excludedAttrs.slice(),
          detailCards: this.detailCards.slice(),
          semanticSearchEnabled: this.semanticSearchEnabled,
          smartFillEnabled: this.smartFillEnabled,
          aiEnabled: this.aiEnabled,
          aiStyleAdapt: this.aiStyleAdapt,
          aiCloudSync: this.aiCloudSync,
          aiRailEnabled: this.aiRailEnabled,
          // 搜索词不跨刷新保留：刷新后残留的旧词会让列表显示「无匹配结果」，像是数据丢了
          sortMode: this.sortMode || 'order',
          sortDir: this.sortDir || 'desc',
          groupsOnTop: this.groupsOnTop,
          layoutMode: this.layoutMode,
          historyMax: this.historyMax,
          docScrollTop: (typeof document !== 'undefined' && document.documentElement) ? (document.documentElement.scrollTop || 0) : 0,
          expandedIds: this.expandedIds.slice(),
          _preferredLayoutMode: this._preferredLayoutMode || null,
          _mobileLayoutMode: this._mobileLayoutMode,
          _customCardOrder: ds._customCardOrder || null,
        }
        if (!safeSetItem(UI_STATE_KEY, JSON.stringify(s))) {
          console.warn('[LinkVault] Failed to save UI state: storage full or unavailable')
        }
      } catch (e) { console.warn('[LinkVault] Failed to save UI state:', (e as Error).message) }
    },

    restoreUIState() {
      try {
        // UI 状态 JSON 字段由下方运行时守卫收窄；与旧 JSON.parse 一致用宽松类型
        const s = safeJsonParse<{
          curCat?: string
          sortMode?: SortMode
          sortDir?: SortDir
          groupsOnTop?: boolean
          layoutMode?: LayoutMode
          historyMax?: number
          searchQuery?: string
          activeAttrs?: string[]
          excludedAttrs?: string[]
          focusedGroupId?: string
          detailCards?: string[]
          semanticSearchEnabled?: boolean
          smartFillEnabled?: boolean
          aiEnabled?: boolean
          aiStyleAdapt?: boolean
          aiCloudSync?: boolean
          aiRailEnabled?: boolean
          expandedIds?: string[]
          _preferredLayoutMode?: LayoutMode
          _mobileLayoutMode?: LayoutMode
          _customCardOrder?: Array<{ t: 'g' | 'b'; id: string }>
          docScrollTop?: number
        } | null>(safeGetItem(UI_STATE_KEY), null)
        if (!s) {
          if (this.isMobile && this.layoutMode === 'grid') {
            this.layoutMode = this._mobileLayoutMode
          }
          this._migrateLegacyExpanded()
          return
        }
        const ds = useDataStore()
        // 审计 R37：curCat 不过滤已删除分类 id。若 localStorage 残留指向已删分类的 id（跨会话/同步/
        // 导入/异常写），filtered* 会返回空列表。用 categoryMap 校验：不存在或已软删则回退 CAT_ALL。
        // 分享态保护：若当前处于分享只读态，严禁将本地上次会话的 curCat/focusedGroupId/searchQuery/attrs 覆盖进来，
        // 否则会冲掉分享链接指定的分类或组，并触发 share.ts 侦听器调用 exit() 误退至本地空库
        if (!this.shareMode) {
          if (s.curCat) {
            if (s.curCat === CAT_ALL || (ds.categoryMap[s.curCat] && !ds.categoryMap[s.curCat].deletedAt)) {
              this.curCat = s.curCat
            } else {
              this.curCat = CAT_ALL
            }
          }
          const attrMap = ds.attributeMap
          const filterValidAttrs = (ids: string[]) =>
            ids.filter((id: string) => !!attrMap[id] && !attrMap[id].deletedAt)
          if (Array.isArray(s.activeAttrs)) this.activeAttrs = filterValidAttrs(s.activeAttrs.slice())
          if (Array.isArray(s.excludedAttrs)) this.excludedAttrs = filterValidAttrs(s.excludedAttrs.slice())
          if (s.focusedGroupId) {
            const fg = ds.groupMap[s.focusedGroupId]
            if (fg && !fg.deletedAt) this.focusedGroupId = s.focusedGroupId
          }
        }
        if (s.sortMode) this.sortMode = s.sortMode
        if (s.sortDir === 'asc' || s.sortDir === 'desc') this.sortDir = s.sortDir
        if (typeof s.groupsOnTop === 'boolean') this.groupsOnTop = s.groupsOnTop
        if (s.layoutMode === 'list' || s.layoutMode === 'grid' || s.layoutMode === 'mini-grid') this.layoutMode = s.layoutMode
        if (typeof s.historyMax === 'number') this.historyMax = clampHistoryMax(s.historyMax)
        if (Array.isArray(s.detailCards)) {
          const gMap = ds.groupMap
          const bMap = ds.bookmarkMap
          // 过滤已不存在 + 软删项：deleteBookmark 不清理 ui.detailCards，刷新后若不过滤软删
          // 会渲染已删卡片（bookmarkMap/groupMap 含软删，故需显式判 deletedAt）。
          this.detailCards = s.detailCards.filter((entry: string) => {
            if (typeof entry === 'string' && entry.startsWith('group:')) {
              const g = gMap[entry.slice(6)]
              return !!g && !g.deletedAt
            }
            const b = bMap[entry]
            return !!b && !b.deletedAt
          })
        }
        if (typeof s.semanticSearchEnabled === 'boolean') {
          this.semanticSearchEnabled = s.semanticSearchEnabled
        }
        if (typeof s.smartFillEnabled === 'boolean') {
          this.smartFillEnabled = s.smartFillEnabled
        }
        if (typeof s.aiEnabled === 'boolean') {
          this.aiEnabled = s.aiEnabled
        }
        if (typeof s.aiStyleAdapt === 'boolean') {
          this.aiStyleAdapt = s.aiStyleAdapt
        }
        if (typeof s.aiCloudSync === 'boolean') {
          this.aiCloudSync = s.aiCloudSync
        }
        if (typeof s.aiRailEnabled === 'boolean') {
          this.aiRailEnabled = s.aiRailEnabled
        }
        // expandedIds 同 detailCards 模式过滤已删/软删项，避免渲染已删卡片的展开态
        if (Array.isArray(s.expandedIds)) {
          const gMap = ds.groupMap
          const bMap = ds.bookmarkMap
          this.expandedIds = s.expandedIds.filter((id: string) => {
            const g = gMap[id]
            if (g) return !g.deletedAt
            const b = bMap[id]
            return !!b && !b.deletedAt
          })
        } else {
          // 存量迁移：仅在旧版无 expandedIds 字段时，从数据层 isExpanded=true 一次性读入
          this._migrateLegacyExpanded()
        }
        if (s._preferredLayoutMode === 'grid' || s._preferredLayoutMode === 'list' || s._preferredLayoutMode === 'mini-grid') {
          this._preferredLayoutMode = s._preferredLayoutMode
        }
        if (s._mobileLayoutMode === 'mini-grid') this._mobileLayoutMode = 'mini-grid'
        // 移动端不可用 grid：还原若落在 grid 上则降级
        if (this.isMobile && this.layoutMode === 'grid') this.layoutMode = this._mobileLayoutMode
        // 审计 R36：_customCardOrder 不过滤已删/不存在卡片 id。useCombinedList 遍历会跳过 stale id
        // 追加未匹配卡到末尾（渲染不错乱），但 stale 条目永久滞留 order 并随 saveUIState 原样回写
        // localStorage 跨会话传播。恢复时按 gMap/bmMap + !deletedAt 过滤，保留有效条目相对顺序。
        if (Array.isArray(s._customCardOrder)) {
          const gMap = ds.groupMap
          const bMap = ds.bookmarkMap
          ds._customCardOrder = s._customCardOrder.filter((entry: { t: 'g' | 'b'; id: string }) => {
            const target = entry.t === 'g' ? gMap[entry.id] : bMap[entry.id]
            return !!target && !target.deletedAt
          })
        }
        if (s.docScrollTop && typeof document !== 'undefined' && document.documentElement) {
          document.documentElement.scrollTop = s.docScrollTop
        }
        // themeStyle 不入 UI state 持久化对象（单一真相源是 theme.ts 的 lv_themeStyle key
        // —— themeSetStyle 写、theme.ts IIFE 启动读回设 DOM 属性）。但 uiStore.themeStyle 内存态
        // 刷新后会重置为默认 'premium'，导致重启后 SettingsPanel 的 :class 高亮与实际 DOM 主题
        // 不一致（实际是 comfortable 却高亮 premium）。此处从 lv_themeStyle 同步回 uiStore.themeStyle，
        // 与 theme.ts 已设的 DOM 态对齐，单一真相源不污染 saveUIState。
        const ts = safeGetItem(K_THEME_STYLE)
        if (ts === 'comfortable' || ts === 'premium') this.themeStyle = ts
        // D1-004：themeMode 同样以 lv_themeMode 为真相源，避免面板默认误显「跟随系统」
        const tm = safeGetItem(K_THEME_MODE)
        this.themeMode = tm === 'auto' ? 'auto' : 'manual'
        this.themeColor = getActiveTheme()
      } catch (e) { console.warn('[LinkVault] Failed to restore UI state:', (e as Error).message) }
    },

    setThemeColor(val: 'light' | 'dark', trigger?: ThemeTransitionTrigger) {
      _setTheme(val, trigger)
      this.themeColor = val
      this.themeMode = 'manual'
    },

    toggleTheme(trigger?: ThemeTransitionTrigger) {
      _toggleTheme(trigger)
      this.themeColor = getActiveTheme()
      if (this.themeMode === 'auto') {
        this.themeMode = 'manual'
      }
    },

    toggleAutoTheme() {
      _toggleAutoTheme()
      this.themeMode = safeGetItem(K_THEME_MODE) === 'auto' ? 'auto' : 'manual'
      this.themeColor = getActiveTheme()
    },

    syncThemeFromDOM() {
      this.themeColor = getActiveTheme()
      const tm = safeGetItem(K_THEME_MODE)
      this.themeMode = tm === 'auto' ? 'auto' : 'manual'
      const ts = safeGetItem(K_THEME_STYLE)
      if (ts === 'comfortable' || ts === 'premium') this.themeStyle = ts
    },

    openShareModal(type: 'group' | 'category', id: string) {
      this.shareModalTarget = { type, id }
      this.modals.share = true
    },

    closeShareModal() {
      this.modals.share = false
      this.shareModalTarget = null
    },
  },
})
