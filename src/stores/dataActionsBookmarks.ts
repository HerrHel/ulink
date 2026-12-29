/**
 * dataActionsBookmarks.ts — data store 的书签 CRUD（自 data.ts 逐字迁移，逻辑零改动）
 * deleteBookmark / restoreBookmark / permanentDeleteBookmark 含跨实体级联（组关系、子索引、
 * 属性 membership），经 `this` 直达全 store——这是保持单 store 组合而非拆多 store 的原因之一。
 */
import { toRaw } from 'vue'
import { safeGetItem, safeSetItem, safeJsonParse } from '../lib/storageSafe.js'
import { _indexOfById } from '../lib/dataQuery.js'
import { sameValue } from '../lib/fieldBase.js'
import { useUIStore } from './ui.js'
import { recordGroupBase } from '../lib/groupMembers.js'
import { _denyWrite, DGM_KEY } from './dataShared.js'
import type { DataStoreThis } from './dataShared.js'
import type { Bookmark } from '../types.js'
import { CAT_UNCATEGORIZED } from '../config/constants.js'
import { APP_CANONICAL_BASE, EDGE_ADDON_URL } from '../config/urls.js'
import { getLocale } from '../i18n/index.js'

/** 官网落地页书签的固定 id：跨设备云同步去重的关键，勿改动已有用户的此 id */
export const OFFICIAL_SITE_BM_ID = 'bm_ulink_home'
export const OFFICIAL_SITE_LANDING_ID = 'bm_ulink_landing'
export const OFFICIAL_SITE_APP_ID = 'bm_ulink_app'
export const OFFICIAL_SITE_EDGE_EXT_ID = 'bm_ulink_edge_ext'
/** 品牌链条图标（本地静态 /logo.svg，安全相对路径，杜绝 data: 协议被 safeIconUrl 拒拦） */
export const OFFICIAL_SITE_ICON = '/logo.svg'
/** 宣传页地址（2026-11-25 起 / 直接是应用，宣传页在 /about） */
export const OFFICIAL_SITE_ABOUT_URL = `${APP_CANONICAL_BASE}about`
/** 旧宣传页地址：迁移时只改写仍等于它的书签 URL */
const LEGACY_LANDING_URL = `${APP_CANONICAL_BASE}?stay=1`

export const bookmarkActions = {
  /** L10：现存书签最大 order + 1，新建书签统一入口（防负数、NaN 与毫秒时间戳整型溢出） */
  nextBookmarkOrder(this: DataStoreThis): number {
    const MAX_SAFE_ORDER = 2147483647
    let max = -1
    for (const b of this.bookmarks) {
      const ord = typeof b.order === 'number' && Number.isFinite(b.order) ? b.order : -1
      if (ord > max && ord < MAX_SAFE_ORDER) {
        max = ord
      }
    }
    return max + 1
  },

  /**
   * PERF-4：批量写 bookmark.attributes，合并 dirty，末尾一次 _bumpSearchVersion。
   * 用于死链全量检查等「多 id 同字段」场景，避免 N 次 updateBookmark 风暴。
   */
  batchPatchBookmarkAttributes(this: DataStoreThis, patches: Record<string, Record<string, unknown>>) {
    if (_denyWrite()) return
    const ids = Object.keys(patches)
    if (!ids.length) return
    let bumped = false
    for (const id of ids) {
      const idx = _indexOfById(this.bookmarks, this._bmMap, id)
      if (idx < 0) continue
      const prev = this.bookmarks[idx]
      // 软删实体不更新 attributes，防污染 updatedAt 与云端墓碑
      if (prev.deletedAt) continue
      this._saveLocalHistory(id, { ...prev })
      this._trackChange(id, 'attributes')
      this.bookmarks[idx] = {
        ...prev,
        attributes: patches[id] as Bookmark['attributes'],
        updatedAt: Date.now(),
      }
      this._bmMap[id] = this.bookmarks[idx]
      this._markDirty(id)
      bumped = true
    }
    if (bumped) this._searchIndexDirty = true
  },

  /** 持久化 _deletedGroupMemberships 到 localStorage，用于恢复时跨会话保持组关联 */
  _persistDeletedGroupMemberships(this: DataStoreThis) {
    const obj: Record<string, string[]> = {}
    for (const [id, groupIds] of this._deletedGroupMemberships) obj[id] = groupIds
    safeSetItem(DGM_KEY, JSON.stringify(obj))
  },
  /** 从 localStorage 恢复 _deletedGroupMemberships */
  _restoreDeletedGroupMemberships(this: DataStoreThis) {
    const obj = safeJsonParse<Record<string, string[]> | null>(safeGetItem(DGM_KEY), null)
    if (obj) this._deletedGroupMemberships = new Map(Object.entries(obj))
  },
  /** 只追加新 ID，先检查整批，拒绝时不留下半批索引或待同步标记。 */
  appendBookmarks(this: DataStoreThis, items: Bookmark[]): boolean {
    if (_denyWrite()) return false
    if (!items.length) return true
    const seen = new Set<string>()
    const entries: Bookmark[] = []
    for (const bm of items) {
      if (seen.has(bm.id) || this._bmMap[bm.id]) return false
      seen.add(bm.id)
      const entry = { ...bm }
      if (entry.parentId === entry.id || (entry.parentId && this._bmMap[entry.parentId]?.deletedAt)) {
        entry.parentId = null
      }
      entries.push(entry)
    }
    // 从底层数组复制，避免把旧记录逐个包装成代理再存回新数组。
    this.bookmarks = toRaw(this.bookmarks).concat(entries)
    for (const entry of entries) {
      this._bmMap[entry.id] = entry
      if (entry.parentId) (this._childrenIdx[entry.parentId] ??= []).push(entry.id)
      this._markDirty(entry.id)
      this._newIds.add(entry.id)
    }
    this._searchIndexDirty = true
    this._debouncedBumpSearchVersion()
    return true
  },

  addBookmark(this: DataStoreThis, bm: Bookmark) {
    if (_denyWrite()) return false
    // 新 id 通常不在映射中。直接扫描底层数组，避免为每条旧书签创建响应式代理。
    const existingIdx = _indexOfById(toRaw(this.bookmarks), toRaw(this._bmMap), bm.id)
    if (existingIdx >= 0) {
      const entry = { ...bm }
      if (entry.parentId === entry.id || (entry.parentId && this._bmMap[entry.parentId]?.deletedAt)) {
        entry.parentId = null
      }
      this.bookmarks[existingIdx] = entry
      this._bmMap[entry.id] = entry
      this._syncMaps()
      this._markDirty(entry.id)
      this._searchIndexDirty = true
      this._debouncedBumpSearchVersion()
      return true
    }
    return this.appendBookmarks([bm])
  },

  /**
   * 官网落地页书签（双入口改造配套）：给每个库补一条指向宣传页的入口书签。
   * 2026-11-25 起宣传页在 /about（/ 直接是应用），旧的 /?stay=1 链接由下方迁移改写。
   *
   * 幂等三重护栏：
   *  1. localStorage 标记（lv_landing_bm_done）：本机一旦处理过就不再动，
   *     用户「彻底删除」该书签后也不会被下次启动复活；
   *  2. 固定 id（bm_ulink_home）全表查重（含 deletedAt 软删墓碑）：跨设备经云同步
   *     去重——设备 A 添加并上云后，设备 B 启动时查到同 id 即跳过，不产生副本；
   *  3. _denyWrite()：分享只读态下不写入。
   * 启动时机见 useAppLifecycle（数据装载后、分享路由分流之后）。
   */
  /**
   * 官网与主应用入口书签：
   * 主书签「与链ulink」挂载三个子书签：
   *  1.「宣传页」指向 /about（旧值 /?stay=1 启动时幂等改写，用户手改过的 URL 不动）；
   *  2.「app页」指向 /app；
   *  3.「Edge扩展」指向 Edge 官方扩展商店详情页。
   *
   * 幂等与升级护栏：
   *  1. 用户彻底删除该书签后（lv_landing_bm_done 且全表无此 id）不复活；
   *  2. 存量老用户（已有 bm_ulink_home）自动迁移：更新旧名「与链官网」为「与链ulink」，
   *     并幂等补齐缺失的「宣传页」、「app页」和「Edge扩展」子书签；
   *  3. 全新安装：直接写入主书签（默认展开）+ 三个子书签；
   *  4. 分享只读态（_denyWrite）下不写入。
   */
  ensureOfficialSiteBookmark(this: DataStoreThis): boolean {
    if (_denyWrite()) return false
    const isEn = getLocale() === 'en-US'
    const now = Date.now()

    const existingHome = this.bookmarks.find(b => b.id === OFFICIAL_SITE_BM_ID)
    // 护栏 1：用户曾经彻底删除了该书签，尊重删除，绝不强行复活
    if (!existingHome && safeGetItem('lv_landing_bm_done')) {
      return false
    }

    // 护栏 2：存量平滑升级（已有主书签且未软删）
    if (existingHome) {
      safeSetItem('lv_landing_bm_done', '1')
      let changed = false
      if (!existingHome.deletedAt) {
        const expectedTitle = isEn ? 'ulink' : '与链ulink'
        const updates: Partial<Bookmark> = {}
        if (existingHome.title === '与链官网' || existingHome.title === 'ulink website') {
          updates.title = expectedTitle
          updates.isExpanded = true
        }
        if (existingHome.icon !== OFFICIAL_SITE_ICON) {
          updates.icon = OFFICIAL_SITE_ICON
        }
        if (existingHome.url === LEGACY_LANDING_URL) {
          updates.url = OFFICIAL_SITE_ABOUT_URL
        }

        // 补齐或升级子书签 1：宣传页
        const landingBm = this.bookmarks.find(b => b.id === OFFICIAL_SITE_LANDING_ID)
        if (!landingBm) {
          this.addBookmark({
            id: OFFICIAL_SITE_LANDING_ID,
            title: isEn ? 'Landing' : '宣传页',
            url: OFFICIAL_SITE_ABOUT_URL,
            username: '',
            password: '',
            notes: isEn ? 'Product introduction (/about)' : '产品介绍页（/about）',
            icon: OFFICIAL_SITE_ICON,
            categoryId: existingHome.categoryId || CAT_UNCATEGORIZED,
            parentId: OFFICIAL_SITE_BM_ID,
            order: 0,
            useCount: 0,
            attributes: {},
            isExpanded: false,
            createdAt: now,
            updatedAt: now,
          })
          changed = true
        } else {
          const landingUpdates: Partial<Bookmark> = {}
          if (landingBm.icon !== OFFICIAL_SITE_ICON) landingUpdates.icon = OFFICIAL_SITE_ICON
          // 宣传页搬到 /about：只改写仍是旧默认值的 URL，用户手改过的不动
          if (landingBm.url === LEGACY_LANDING_URL) {
            landingUpdates.url = OFFICIAL_SITE_ABOUT_URL
            if (landingBm.notes === '宣传落地页（?stay=1）' || landingBm.notes === 'Showcase landing page (?stay=1)') {
              landingUpdates.notes = isEn ? 'Product introduction (/about)' : '产品介绍页（/about）'
            }
          }
          if (Object.keys(landingUpdates).length > 0) {
            this.updateBookmark(OFFICIAL_SITE_LANDING_ID, landingUpdates)
            changed = true
          }
        }

        // 补齐或升级子书签 2：app页
        const appBm = this.bookmarks.find(b => b.id === OFFICIAL_SITE_APP_ID)
        if (!appBm) {
          this.addBookmark({
            id: OFFICIAL_SITE_APP_ID,
            title: isEn ? 'App' : 'app页',
            url: `${APP_CANONICAL_BASE}app`,
            username: '',
            password: '',
            notes: isEn ? 'Main app (/app)' : '应用主体入口（/app）',
            icon: OFFICIAL_SITE_ICON,
            categoryId: existingHome.categoryId || CAT_UNCATEGORIZED,
            parentId: OFFICIAL_SITE_BM_ID,
            order: 1,
            useCount: 0,
            attributes: {},
            isExpanded: false,
            createdAt: now,
            updatedAt: now,
          })
          changed = true
        } else if (appBm.icon !== OFFICIAL_SITE_ICON) {
          this.updateBookmark(OFFICIAL_SITE_APP_ID, { icon: OFFICIAL_SITE_ICON })
          changed = true
        }

        // 补齐或升级子书签 3：Edge扩展
        const edgeExtBm = this.bookmarks.find(b => b.id === OFFICIAL_SITE_EDGE_EXT_ID)
        if (!edgeExtBm) {
          // 存量老用户：默认展开父书签，便于直观看到新补齐的「Edge扩展」
          updates.isExpanded = true
          this.addBookmark({
            id: OFFICIAL_SITE_EDGE_EXT_ID,
            title: isEn ? 'Edge Extension' : 'Edge扩展',
            url: EDGE_ADDON_URL,
            username: '',
            password: '',
            notes: isEn ? 'Microsoft Edge Add-ons Store' : '微软 Edge 官方扩展商店安装入口',
            icon: OFFICIAL_SITE_ICON,
            categoryId: existingHome.categoryId || CAT_UNCATEGORIZED,
            parentId: OFFICIAL_SITE_BM_ID,
            order: 2,
            useCount: 0,
            attributes: {},
            isExpanded: false,
            createdAt: now,
            updatedAt: now,
          })
          changed = true
        } else if (edgeExtBm.icon !== OFFICIAL_SITE_ICON || edgeExtBm.url !== EDGE_ADDON_URL) {
          this.updateBookmark(OFFICIAL_SITE_EDGE_EXT_ID, { icon: OFFICIAL_SITE_ICON, url: EDGE_ADDON_URL })
          changed = true
        }

        if (Object.keys(updates).length > 0) {
          this.updateBookmark(OFFICIAL_SITE_BM_ID, updates)
          changed = true
        }
      }
      return changed
    }

    // 全新安装：写入主书签 + 3 个子书签
    const sibs = this.bookmarks.filter(
      b => !b.parentId && (b.categoryId === CAT_UNCATEGORIZED || b.categoryId === '')
    )
    let minOrder = 0
    if (sibs.length > 0) {
      minOrder = sibs[0].order
      for (let i = 1; i < sibs.length; i++) {
        if (sibs[i].order < minOrder) minOrder = sibs[i].order
      }
    }
    const order = sibs.length > 0 ? minOrder - 1 : 0

    this.addBookmark({
      id: OFFICIAL_SITE_BM_ID,
      title: isEn ? 'ulink' : '与链ulink',
      url: OFFICIAL_SITE_ABOUT_URL,
      username: '',
      password: '',
      notes: isEn ? 'ulink official entry' : '与链官方站点',
      icon: OFFICIAL_SITE_ICON,
      categoryId: CAT_UNCATEGORIZED,
      parentId: null,
      order,
      useCount: 0,
      attributes: {},
      isExpanded: true,
      createdAt: now,
      updatedAt: now,
    })

    this.addBookmark({
      id: OFFICIAL_SITE_LANDING_ID,
      title: isEn ? 'Landing' : '宣传页',
      url: OFFICIAL_SITE_ABOUT_URL,
      username: '',
      password: '',
      notes: isEn ? 'Product introduction (/about)' : '产品介绍页（/about）',
      icon: OFFICIAL_SITE_ICON,
      categoryId: CAT_UNCATEGORIZED,
      parentId: OFFICIAL_SITE_BM_ID,
      order: 0,
      useCount: 0,
      attributes: {},
      isExpanded: false,
      createdAt: now,
      updatedAt: now,
    })

    this.addBookmark({
      id: OFFICIAL_SITE_APP_ID,
      title: isEn ? 'App' : 'app页',
      url: `${APP_CANONICAL_BASE}app`,
      username: '',
      password: '',
      notes: isEn ? 'Main app (/app)' : '应用主体入口（/app）',
      icon: OFFICIAL_SITE_ICON,
      categoryId: CAT_UNCATEGORIZED,
      parentId: OFFICIAL_SITE_BM_ID,
      order: 1,
      useCount: 0,
      attributes: {},
      isExpanded: false,
      createdAt: now,
      updatedAt: now,
    })

    this.addBookmark({
      id: OFFICIAL_SITE_EDGE_EXT_ID,
      title: isEn ? 'Edge Extension' : 'Edge扩展',
      url: EDGE_ADDON_URL,
      username: '',
      password: '',
      notes: isEn ? 'Microsoft Edge Add-ons Store' : '微软 Edge 官方扩展商店安装入口',
      icon: OFFICIAL_SITE_ICON,
      categoryId: CAT_UNCATEGORIZED,
      parentId: OFFICIAL_SITE_BM_ID,
      order: 2,
      useCount: 0,
      attributes: {},
      isExpanded: false,
      createdAt: now,
      updatedAt: now,
    })

    safeSetItem('lv_landing_bm_done', '1')
    return true
  },
  updateBookmark(this: DataStoreThis, id: string, changes: Partial<Bookmark>) {
    if (_denyWrite()) return
    if (changes.parentId) {
      if (changes.parentId === id) {
        changes = { ...changes, parentId: null }
      } else {
        const parent = this._bmMap[changes.parentId]
        if (parent && parent.deletedAt) {
          changes = { ...changes, parentId: null }
        } else if (parent) {
          // 深度防环检测：溯源祖先链，杜绝 A -> B -> A 间接循环与环状依赖导致的死循环
          const visited = new Set<string>([id])
          let ancestorId: string | null = changes.parentId
          let hasCycle = false
          while (ancestorId) {
            if (visited.has(ancestorId)) {
              hasCycle = true
              break
            }
            visited.add(ancestorId)
            ancestorId = this._bmMap[ancestorId]?.parentId || null
          }
          if (hasCycle) {
            changes = { ...changes, parentId: null }
          }
        }
      }
    }
    const idx = _indexOfById(this.bookmarks, this._bmMap, id)
    if (idx >= 0) {
      const prev = this.bookmarks[idx]
      this._saveLocalHistory(id, { ...prev })
      for (const key of Object.keys(changes)) {
        // LOCK-FIX：仅 track 真实变化的字段。全量 patch 调用方（saveBm 编辑/移动书签等）
        // 会把未改动的 username 等字段一并放进 changes，无条件 track 会使锁定态下
        // 仅改分类/标题的书签被 _opNeedsUnlock 误判为「触及敏感字段」，同步徽章误显
        // 「N 项等待解锁后同步」。值未变的字段不 track：partial push 也不推送，云端
        // 值本相同，无副作用。对象字段（attributes 等）每次 spread 恒为新引用，按内容比，
        // 否则没动过的属性会被当成改动，与他端的真改动误报冲突。
        if (!sameValue(key, (changes as Record<string, unknown>)[key], (prev as Record<string, unknown>)[key])) {
          this._trackChange(id, key)
        }
      }
      // DATA-4：parentId 变更时维护 _childrenIdx，否则 childrenMap 残留/缺失
      if ('parentId' in changes && changes.parentId !== prev.parentId) {
        if (prev.parentId) {
          const sib = this._childrenIdx[prev.parentId]
          if (sib) {
            const ci = sib.indexOf(id)
            if (ci >= 0) sib.splice(ci, 1)
          }
        }
        const nextParent = changes.parentId
        if (nextParent) {
          const sib = this._childrenIdx[nextParent]
          if (sib) {
            if (sib.indexOf(id) === -1) sib.push(id)
          } else {
            this._childrenIdx[nextParent] = [id]
          }
        }
      }
      this.bookmarks[idx] = { ...prev, ...changes, updatedAt: Date.now() }
      this._bmMap[id] = this.bookmarks[idx]
      this._markDirty(id)
      this._searchIndexDirty = true
    }
  },
  /** useCount 静默累加（R-RESURRECT）：统计计数不 bump updatedAt、不标脏/track。
   *  旧实现 openBookmark 走 updateBookmark——「点开书签」这种无实质编辑的行为也会
   *  生成同步 op，离线积压的存活快照上线后会把远端更新的软删墓碑盖掉（删除复活）。
   *  计数仍随调用方的 debouncedSaveAppData 落盘，并在该项下次因真实编辑入队时搭车
   *  同步到云端。 */
  bumpBookmarkUseCount(this: DataStoreThis, id: string) {
    if (_denyWrite()) return
    const visited = new Set<string>()
    let curId: string | null = id
    while (curId && !visited.has(curId)) {
      visited.add(curId)
      const bm: Bookmark | undefined = this._bmMap[curId]
      if (!bm || bm.deletedAt) break
      bm.useCount = (bm.useCount || 0) + 1
      curId = bm.parentId || null
    }
  },
  deleteBookmark(this: DataStoreThis, id: string) {
    if (_denyWrite()) return
    const idx = _indexOfById(this.bookmarks, this._bmMap, id)
    if (idx < 0) return
    const bm = this.bookmarks[idx]
    this.bookmarks[idx] = { ...bm, deletedAt: Date.now(), updatedAt: Date.now() }
    this._bmMap[id] = this.bookmarks[idx]
    this._trackChange(id, 'deletedAt')
    this._markDirty(id)
    const ui = useUIStore()
    if (ui.editingId === id) ui.editingId = null
    if (ui.aiEnrichTargetBmId === id) {
      ui.aiEnrichTargetBmId = null
      ui.modals.aiEnrich = false
    }
    if (ui.quickLookBmId === id) {
      ui.closeQuickLook()
    } else if (Array.isArray(ui.quickLookHistory)) {
      ui.quickLookHistory = ui.quickLookHistory.filter(x => x !== id)
    }
    const dIdx = ui.detailCards.indexOf(id)
    if (dIdx >= 0) ui.detailCards.splice(dIdx, 1)
    const bSelIdx = ui.batchSelected.indexOf(id)
    if (bSelIdx >= 0) ui.batchSelected.splice(bSelIdx, 1)
    const expIdx = ui.expandedIds.indexOf(id)
    if (expIdx >= 0) ui.expandedIds.splice(expIdx, 1)
    // 从 childrenIdx 中移除
    if (bm.parentId) {
      const sib = this._childrenIdx[bm.parentId]
      if (sib) {
        const ci = sib.indexOf(id)
        if (ci >= 0) sib.splice(ci, 1)
      }
    }
    delete this._childrenIdx[id]
    // 记录被删除书签原本所属的组，以便恢复时还原
    const groupIds: string[] = []
    for (let gi = 0; gi < this.siblingGroups.length; gi++) {
      const g = this.siblingGroups[gi]
      const bi = g.bookmarkIds.indexOf(id)
      if (bi >= 0) {
        groupIds.push(g.id)
        const next = g.bookmarkIds.filter((_, i) => i !== bi)
        recordGroupBase(useUIStore().curSpace, g.id, g.bookmarkIds, next)
        this._trackChange(g.id, 'bookmarkIds')
        this.siblingGroups[gi] = { ...g, bookmarkIds: next }
        this._grpMap[g.id] = this.siblingGroups[gi]
        this._markDirty(g.id)
      }
    }
    if (groupIds.length) this._deletedGroupMemberships.set(id, groupIds)
    this._persistDeletedGroupMemberships()
    // 同一份记录也写在行上，别的设备恢复时才放得回去
    if (groupIds.length || bm.restoreHint?.groups) this._setRestoreHint(id, groupIds.length ? { groups: groupIds } : {})
    this._searchIndexDirty = true
  },
  _setRestoreHint(this: DataStoreThis, id: string, hint: NonNullable<Bookmark['restoreHint']>) {
    const idx = _indexOfById(this.bookmarks, this._bmMap, id)
    if (idx < 0) return
    this._trackChange(id, 'restoreHint')
    this.bookmarks[idx] = { ...this.bookmarks[idx], restoreHint: hint }
    this._bmMap[id] = this.bookmarks[idx]
    this._markDirty(id)
  },
  restoreBookmark(this: DataStoreThis, id: string) {
    if (_denyWrite()) return
    this._restoreItem('bookmarks', id)
    // RE-8：恢复后重建 _childrenIdx，否则父下子书签不可见直至下次 _syncMaps
    const bm = this._bmMap[id]
    if (bm?.parentId) {
      const parent = this._bmMap[bm.parentId]
      if (parent && !parent.deletedAt) {
        const sib = this._childrenIdx[bm.parentId]
        if (sib) {
          if (sib.indexOf(id) === -1) sib.push(id)
        } else {
          this._childrenIdx[bm.parentId] = [id]
        }
      } else {
        // 父已删：降为顶层，避免挂在幽灵父下。父还在回收站就记下来，父恢复时挂回去
        const parentId = bm.parentId
        const trashedParent = !!parent
        const idx = _indexOfById(this.bookmarks, this._bmMap, id)
        if (idx >= 0) {
          this.bookmarks[idx] = { ...this.bookmarks[idx], parentId: null, updatedAt: Date.now() }
          this._bmMap[id] = this.bookmarks[idx]
        } else {
          bm.parentId = null
        }
        this._trackChange(id, 'parentId', parentId)
        if (trashedParent) this._setRestoreHint(id, { ...this._bmMap[id].restoreHint, parent: parentId })
      }
    }
    // 先于自己恢复的子书签挂回来
    for (const child of this.bookmarks.filter(b => b.restoreHint?.parent === id)) {
      const { parent: _used, ...rest } = child.restoreHint!
      this._setRestoreHint(child.id, rest)
      let cycle = child.id === id
      for (let up = this._bmMap[id]?.parentId, n = 0; up && !cycle && n < 100; up = this._bmMap[up]?.parentId, n++) cycle = up === child.id
      if (child.deletedAt || child.parentId || cycle) continue
      const idx = _indexOfById(this.bookmarks, this._bmMap, child.id)
      this._trackChange(child.id, 'parentId')
      this.bookmarks[idx] = { ...this.bookmarks[idx], parentId: id, updatedAt: Date.now() }
      this._bmMap[child.id] = this.bookmarks[idx]
    }
    // 若被恢复的书签自身是父书签，则为其重建 _childrenIdx（使未删子书签即时可见）
    const activeChildren = this.bookmarks.filter(b => b.parentId === id && !b.deletedAt)
    if (activeChildren.length > 0) {
      this._childrenIdx[id] = activeChildren.map(c => c.id)
    }
    // 恢复被删除书签原本所属的组关系
    const hint = this._bmMap[id]?.restoreHint
    const local = this._deletedGroupMemberships.get(id)
    const groupIds = local || hint?.groups ? [...new Set([...(local || []), ...(hint?.groups || [])])] : null
    if (hint?.groups) {
      const { groups: _used, ...rest } = hint
      this._setRestoreHint(id, rest)
    }
    if (groupIds) {
      for (const gid of groupIds) {
        const gIdx = _indexOfById(this.siblingGroups, this._grpMap, gid)
        if (gIdx >= 0 && this.siblingGroups[gIdx].bookmarkIds.indexOf(id) === -1) {
          const g = this.siblingGroups[gIdx]
          recordGroupBase(useUIStore().curSpace, gid, g.bookmarkIds, [...g.bookmarkIds, id])
          this._trackChange(gid, 'bookmarkIds')
          this.siblingGroups[gIdx] = { ...g, bookmarkIds: [...g.bookmarkIds, id] }
          this._grpMap[gid] = this.siblingGroups[gIdx]
          this._markDirty(g.id)
        }
      }
      this._deletedGroupMemberships.delete(id)
      this._persistDeletedGroupMemberships()
    }
    // r10-attr-restore B1：回填此书签被删属性时抹掉的 attributes 键
    this._restoreAttrMemberships(id, 'bookmark')
  },

  // ── 回收站：永久删除 ──
  permanentDeleteBookmark(this: DataStoreThis, id: string, opts?: { skipPersist?: boolean }) {
    if (_denyWrite()) return
    // 先记录 children 关系，移除前清理索引
    const bm = this._bmMap[id]
    if (bm?.parentId && this._childrenIdx[bm.parentId]) {
      const ci = this._childrenIdx[bm.parentId].indexOf(id)
      if (ci >= 0) this._childrenIdx[bm.parentId].splice(ci, 1)
    }
    // RC-1：遍历所有子孙（非仅直接子项）清除 parentId，避免孤儿不可见。
    // 旧实现只依赖 this._childrenIdx[id]，但在父书签处于回收站时 _syncMaps 未将其子放入索引，
    // 致使永久删除时 queue 为空，存活子孙书签沦为悬空孤儿永久不可见。
    // 现联合扫描 this.bookmarks 确保全量捕获直接与多代子孙。
    const directChildIds = new Set<string>()
    if (this._childrenIdx[id]) {
      for (const cid of this._childrenIdx[id]) directChildIds.add(cid)
    }
    for (const b of this.bookmarks) {
      if (b.parentId === id) directChildIds.add(b.id)
    }
    const queue: string[] = Array.from(directChildIds)
    const now = Date.now()
    while (queue.length) {
      const cid = queue.shift()!
      const cIdx = _indexOfById(this.bookmarks, this._bmMap, cid)
      if (cIdx >= 0) {
        const next = { ...this.bookmarks[cIdx], parentId: null, updatedAt: now }
        this.bookmarks[cIdx] = next
        this._trackChange(cid, 'parentId')
        this._bmMap[cid] = next
        this._markDirty(cid)
      } else {
        const cbm = this._bmMap[cid]
        if (cbm) {
          this._trackChange(cid, 'parentId')
          cbm.parentId = null
          cbm.updatedAt = now
          this._markDirty(cid)
        }
      }
      // 注意：子孙书签并未被永久删除，只是将其 parentId 解绑提升为顶级，因此绝不能调用 _dropAttrMemberships(cid)
      if (this._childrenIdx[cid]) {
        for (const gcid of this._childrenIdx[cid]) {
          if (!queue.includes(gcid)) queue.push(gcid)
        }
        delete this._childrenIdx[cid]
      } else {
        for (const b of this.bookmarks) {
          if (b.parentId === cid && !queue.includes(b.id)) {
            queue.push(b.id)
          }
        }
      }
    }
    delete this._childrenIdx[id]
    // 从所有组中剔除对该书签的直接引用，防止悬空 ID（浅拷贝替换保证响应式感知）
    for (let i = 0; i < this.siblingGroups.length; i++) {
      const g = this.siblingGroups[i]
      if (g.bookmarkIds && g.bookmarkIds.includes(id)) {
        const remaining = g.bookmarkIds.filter(bid => bid !== id)
        recordGroupBase(useUIStore().curSpace, g.id, g.bookmarkIds, remaining)
        this.siblingGroups[i] = { ...g, bookmarkIds: remaining, updatedAt: now }
        this._grpMap[g.id] = this.siblingGroups[i]
        this._trackChange(g.id, 'bookmarkIds')
        this._markDirty(g.id)
      }
    }
    const ui = useUIStore()
    if (ui.editingId === id) ui.editingId = null
    if (ui.aiEnrichTargetBmId === id) {
      ui.aiEnrichTargetBmId = null
      ui.modals.aiEnrich = false
    }
    if (ui.quickLookBmId === id) {
      ui.closeQuickLook()
    } else if (Array.isArray(ui.quickLookHistory)) {
      ui.quickLookHistory = ui.quickLookHistory.filter(x => x !== id)
    }
    const dIdx = ui.detailCards.indexOf(id)
    if (dIdx >= 0) ui.detailCards.splice(dIdx, 1)
    const bSelIdx = ui.batchSelected.indexOf(id)
    if (bSelIdx >= 0) ui.batchSelected.splice(bSelIdx, 1)
    const expIdx = ui.expandedIds.indexOf(id)
    if (expIdx >= 0) ui.expandedIds.splice(expIdx, 1)
    this._permanentDelete('bookmarks', id)
    delete this._bmMap[id]
    this._deletedGroupMemberships.delete(id)
    if (!opts?.skipPersist) this._persistDeletedGroupMemberships()
    // r10-attr-restore B1：本实体永久删，清其 _deletedAttrMemberships 预订 membership
    this._dropAttrMemberships(id)
    this._searchIndexDirty = true
  },
}
