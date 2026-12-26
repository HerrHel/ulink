/**
 * menuConfig.ts — 右键/长按上下文菜单统一配置（单一来源）
 *
 * ContextMenu.vue（PC 右键）与 useApp.ts（移动端长按）共用同一份菜单定义：
 * - MENU_ITEMS：action → 默认文案 / 危险标记
 * - MENU_RULES：上下文 type → 右键菜单 action 序列（含 per-type 文案覆盖）
 * - LONGPRESS_RULES：上下文 type → 长按菜单 action 子集（移动端空间有限）
 * - dispatchMenuAction：action → 业务执行唯一出口
 * - buildLongPressItems：长按菜单 items 生成（条件项/动态文案在此统一处理）
 *
 * 历史：两套手写配置（ContextMenu.vue RULES/_dispatchAction、useApp.ts 长按 items）
 * 各自维护，增删菜单项需改两处。统一后只改本文件。
 */
import { useDataStore } from '../stores/data.js'
import { useUIStore } from '../stores/ui.js'
import { useAppStore } from '../stores/app.js'
import { useActionSheetStore } from '../stores/actionSheet.js'
import { copyToClipboard } from '../utils.js'
import { ACTIONS, CAT_ALL, CAT_UNCATEGORIZED, ATTR_IS_GROUP } from '../config/constants.js'
import { visit, openBmModal, deleteBookmarkWithUndo, addSub } from '../composables/domain/useBookmark.js'
import { openDetail, deleteCategory, deleteAttribute, openCatModal } from '../composables/ui/useUI.js'
import { editGroup, deleteGroup, removeBmFromGroup, createNoteAndFocus, toggleGroupFocus } from '../composables/domain/useGroup.js'
import { toggleBatchMode } from '../composables/domain/useBatch.js'
import { pushNavState } from '../composables/interaction/useKeyboardOps.js'
import { debouncedSaveAppData } from '../stores/app.js'
import { showConfirm } from './toast.js'
import { t } from '../i18n/index.js'

// 低频操作，点到才加载，不进首屏
const spaceIn = () => import('../composables/domain/useSpaceMove.js')
const spaceOut = () => import('../composables/domain/useSpaceOut.js')
const loadSpaceMove = () => spaceIn().then((m) => m.useSpaceMove())


/** 多选：在主页是移入私密空间，在私密空间里是移回主页 */
export const moveBatchAcross = async (ids: string[]) => useUIStore().curSpace === 'vault'
  ? (await spaceOut()).moveBatchOutOfVault(ids)
  : (await spaceIn()).moveBatchSelectedToVault(ids)

/** 「设为私密」在私密空间里变成「移回主页」；虚拟分类移不出来，返回空 */
export const spaceMoveLabel = (id: string) =>
  useUIStore().curSpace === 'main' ? 'ctx.moveToSpace' : id === CAT_ALL || id === CAT_UNCATEGORIZED ? '' : 'ctx.moveToMain'

export interface MenuEntry {
  action: string
  /** 覆盖默认文案 key（同 action 在不同上下文语义不同，如 EDIT=编辑组名/编辑书签） */
  label?: string
  danger?: boolean
  /** 分组序号（由 sections() 填充）：右键菜单在相邻可见项分组不同时插入分隔线 */
  group?: number
}

/** 按分组声明菜单：每个参数是一组，扁平化后保留 group 序号，形状仍是 MenuEntry[] */
function sections(...groups: MenuEntry[][]): MenuEntry[] {
  return groups.flatMap((g, i) => g.map((e) => ({ ...e, group: i })))
}

/** 默认文案 key 与危险标记（per-type 可用 MENU_RULES/LONGPRESS_RULES 的 label 覆盖） */
export const MENU_ITEMS: Record<string, { label: string; danger?: boolean }> = {
  [ACTIONS.COPY_URL]: { label: 'ctx.copyUrl' },
  [ACTIONS.VISIT]: { label: 'ctx.visit' },
  [ACTIONS.EDIT]: { label: 'common.edit' },
  [ACTIONS.HISTORY]: { label: 'ctx.history' },
  [ACTIONS.PIN]: { label: 'ctx.pin' },
  [ACTIONS.MOVE_TO_CAT]: { label: 'ctx.moveToCat' },
  [ACTIONS.MOVE_TO_SPACE]: { label: 'ctx.moveToSpace' },
  [ACTIONS.MULTI_SELECT]: { label: 'ctx.multiSelect' },
  [ACTIONS.DETAIL]: { label: 'ctx.detail' },
  [ACTIONS.DELETE]: { label: 'common.delete', danger: true },
  [ACTIONS.SHARE_GROUP]: { label: 'ctx.shareGroup' },
  [ACTIONS.ADD_BOOKMARK]: { label: 'ctx.addBookmark' },
  [ACTIONS.ADD_GROUP]: { label: 'ctx.addGroup' },
  [ACTIONS.ADD_CAT]: { label: 'ctx.addCat' },
  [ACTIONS.RENAME_ATTR]: { label: 'ctx.renameAttr' },
  [ACTIONS.EXPAND]: { label: 'cards.expand' },
  [ACTIONS.FOCUS]: { label: 'ctx.focus' },
  [ACTIONS.ADD_SUB]: { label: 'cards.addSubSite' },
  [ACTIONS.ADD_TO_GROUP]: { label: 'ctx.addToGroup' },
  [ACTIONS.SHARE_CATEGORY]: { label: 'ctx.shareCategory' },
  [ACTIONS.EXPORT_CATEGORY]: { label: 'ctx.exportCategory' },
  [ACTIONS.AI_ENRICH]: { label: 'ctx.aiEnrich' },
  [ACTIONS.AI_CHAT]: { label: 'ctx.aiChat' },
}

/** 右键菜单规则（PC）：分组顺序 = 常用操作 → 整理 → AI → 其他 → 危险操作 */
export const MENU_RULES: Record<string, MenuEntry[]> = {
  card: sections(
    [{ action: ACTIONS.COPY_URL }, { action: ACTIONS.EDIT }, { action: ACTIONS.ADD_SUB }],
    [{ action: ACTIONS.PIN }, { action: ACTIONS.MOVE_TO_CAT }, { action: ACTIONS.MOVE_TO_SPACE }],
    [{ action: ACTIONS.AI_CHAT }, { action: ACTIONS.AI_ENRICH }],
    [{ action: ACTIONS.HISTORY }, { action: ACTIONS.DETAIL }, { action: ACTIONS.MULTI_SELECT }],
    [{ action: ACTIONS.DELETE }],
  ),
  sub: sections(
    [{ action: ACTIONS.VISIT, label: 'ctx.detail' }, { action: ACTIONS.EDIT }],
    [{ action: ACTIONS.DELETE }],
  ),
  cat: sections(
    [{ action: ACTIONS.EDIT, label: 'ctx.rename' }, { action: ACTIONS.SHARE_CATEGORY }, { action: ACTIONS.EXPORT_CATEGORY }, { action: ACTIONS.MOVE_TO_SPACE }],
    [{ action: ACTIONS.DELETE }],
  ),
  attr: sections(
    [{ action: ACTIONS.RENAME_ATTR, label: 'ctx.renameAttr' }],
    [{ action: ACTIONS.DELETE }],
  ),
  group: sections(
    [{ action: ACTIONS.DETAIL }, { action: ACTIONS.EDIT, label: 'ctx.editGroupName' }, { action: ACTIONS.ADD_TO_GROUP }],
    [{ action: ACTIONS.PIN }, { action: ACTIONS.MOVE_TO_CAT }, { action: ACTIONS.MOVE_TO_SPACE }, { action: ACTIONS.SHARE_GROUP }],
    [{ action: ACTIONS.AI_CHAT }, { action: ACTIONS.HISTORY }],
    [{ action: ACTIONS.DELETE, label: 'ctx.deleteGroup' }],
  ),
  'group-card': sections(
    [{ action: ACTIONS.VISIT, label: 'ctx.detail' }, { action: ACTIONS.EDIT, label: 'ctx.editBookmark' }],
    [{ action: ACTIONS.DELETE, label: 'ctx.removeFromGroup' }],
  ),
  'rail-empty': [{ action: ACTIONS.ADD_CAT }],
  'grid-empty': [
    { action: ACTIONS.ADD_BOOKMARK },
    { action: ACTIONS.ADD_GROUP },
    { action: ACTIONS.MULTI_SELECT },
  ],
}

/** 长按菜单规则（移动端，子集 + 展开条件项） */
export const LONGPRESS_RULES: Record<string, MenuEntry[]> = {
  card: [
    { action: ACTIONS.EXPAND },
    { action: ACTIONS.AI_CHAT },
    { action: ACTIONS.PIN },
    { action: ACTIONS.COPY_URL },
    { action: ACTIONS.ADD_SUB },
    { action: ACTIONS.AI_ENRICH },
    { action: ACTIONS.DETAIL },
    { action: ACTIONS.EDIT },
    { action: ACTIONS.MOVE_TO_CAT },
    { action: ACTIONS.MOVE_TO_SPACE },
    { action: ACTIONS.DELETE },
  ],
  group: [
    { action: ACTIONS.EXPAND },
    { action: ACTIONS.AI_CHAT },
    { action: ACTIONS.PIN },
    { action: ACTIONS.DETAIL },
    { action: ACTIONS.FOCUS },
    { action: ACTIONS.EDIT, label: 'ctx.editGroup' },
    { action: ACTIONS.ADD_TO_GROUP },
    { action: ACTIONS.MOVE_TO_CAT },
    { action: ACTIONS.MOVE_TO_SPACE },
    { action: ACTIONS.SHARE_GROUP },
    { action: ACTIONS.DELETE, label: 'ctx.deleteGroup' },
  ],
  cat: [
    { action: ACTIONS.SHARE_CATEGORY },
    { action: ACTIONS.EXPORT_CATEGORY },
    { action: ACTIONS.MOVE_TO_SPACE },
    { action: ACTIONS.DELETE, label: 'ctx.deleteCategory' },
  ],
}

/** 书签/组是否可展开（长按菜单 EXPAND 条件项） */
export function canExpandEntry(type: 'card' | 'group' | 'cat', id: string): boolean {
  if (type === 'cat') return false
  const ui = useUIStore()
  if (ui.layoutMode !== 'list') return false
  const ds = useDataStore()
  if (type === 'card') {
    const bm = ds.bookmarkMap[id]
    return !!bm && !!(bm.username || bm.password || (ds.childrenMap[id]?.length))
  }
  const g = ds.groupMap[id]
  return !!g && !!(g.notes && g.notes.trim())
}

/** ADD_SUB 条件项：仅顶层书签（!parentId）可添加子网站 */
export function canAddSub(id: string): boolean {
  const bm = useDataStore().bookmarkMap[id]
  return !!bm && !bm.parentId
}

/** 生成长按菜单 items（条件项过滤 + 置顶/展开动态文案） */
export function buildLongPressItems(
  type: 'card' | 'group' | 'cat',
  id: string,
): Array<{ label: string; action: () => void; danger?: boolean }> {
  const ui = useUIStore()
  const ds = useDataStore()
  const rules = LONGPRESS_RULES[type] || []
  const isMain = ui.curSpace === 'main'
  const items: Array<{ label: string; action: () => void; danger?: boolean }> = []
  for (const entry of rules) {
    if (entry.action === ACTIONS.EXPAND) {
      if (!canExpandEntry(type, id)) continue
      items.push({
        label: ui.expandedIds.includes(id) ? t('cards.collapse') : t('cards.expand'),
        action: () => ui.toggleExpanded(id),
      })
      continue
    }
    if (entry.action === ACTIONS.ADD_SUB && !canAddSub(id)) continue
    const move = entry.action === ACTIONS.MOVE_TO_SPACE && spaceMoveLabel(id)
    if (move === '') continue
    // 私密空间内不显示「分享分类」（分享=公开；入口仅主页）
    if (entry.action === ACTIONS.SHARE_CATEGORY && !isMain) continue
    if (entry.action === ACTIONS.SHARE_CATEGORY && (id === CAT_ALL || id === CAT_UNCATEGORIZED)) continue
    let label = t(move || entry.label || MENU_ITEMS[entry.action]?.label || entry.action)
    if (entry.action === ACTIONS.PIN) {
      const pinned = type === 'card' ? !!ds.bookmarkMap[id]?.pinnedAt : !!ds.groupMap[id]?.pinnedAt
      label = pinned ? t('ctx.unpin') : t('ctx.pin')
    }
    items.push({
      label,
      danger: MENU_ITEMS[entry.action]?.danger,
      action: () => dispatchMenuAction(type, entry.action, id),
    })
  }
  return items
}

/** 菜单 action → 业务执行唯一出口（右键与长按共用） */
export function dispatchMenuAction(type: string, action: string, id: string) {
  const dataStore = useDataStore()
  const ui = useUIStore()
  if (action === ACTIONS.MOVE_TO_SPACE && ui.curSpace === 'vault') {
    void spaceOut().then((m) => m.moveOutOfVault(type === 'card' ? { bookmarks: [id] } : type === 'group' ? { groups: [id] } : { category: id }))
    return
  }
  if (type === 'card') {
    if (action === ACTIONS.COPY_URL) {
      const bm = dataStore.bookmarkMap[id]
      if (bm && bm.url) copyToClipboard(bm.url, t('ctx.url'))
      return
    }
    if (action === ACTIONS.AI_CHAT) {
      ui.attachCardToAi('bm', id)
      ui.openAiAssistant()
      return
    }
    if (action === ACTIONS.ADD_SUB) {
      if (canAddSub(id)) addSub(id)
      return
    }
    if (action === ACTIONS.AI_ENRICH) {
      ui.openAiEnrich(id)
      return
    }
    if (action === ACTIONS.DETAIL) openDetail(id)
    if (action === ACTIONS.VISIT) visit(null, id)
    if (action === ACTIONS.EDIT) openBmModal(id)
    if (action === ACTIONS.DELETE) deleteBookmarkWithUndo(id, true)
    if (action === ACTIONS.HISTORY) {
      pushNavState()
      ui.historyItemId = id
      ui.historyItemType = 'bookmark'
      ui.panels.history = true
    }
    if (action === ACTIONS.PIN) { dataStore.togglePin('bookmark', id); debouncedSaveAppData() }
    if (action === ACTIONS.MOVE_TO_CAT) useActionSheetStore().showBmCategoryPicker(id)
    if (action === ACTIONS.MOVE_TO_SPACE) void loadSpaceMove().then((m) => m.moveBookmarksToVault([id]))
    if (action === ACTIONS.MULTI_SELECT) {
      if (!ui.batchMode) toggleBatchMode()
      if (id && !ui.batchSelected.includes(id)) ui.batchSelected.push(id)
    }
    return
  }
  if (type === 'sub') {
    if (action === ACTIONS.VISIT) openDetail(id)
    if (action === ACTIONS.EDIT) openBmModal(id)
    if (action === ACTIONS.DELETE) deleteBookmarkWithUndo(id, true)
    return
  }
  if (type === 'cat') {
    if (action === ACTIONS.EDIT) openCatModal()
    if (action === ACTIONS.SHARE_CATEGORY) {
      // 虚拟分类/私密空间无分享入口（菜单已按条件隐藏，此处防御）
      if (id !== CAT_ALL && id !== CAT_UNCATEGORIZED && ui.curSpace === 'main') {
        ui.openShareModal('category', id)
      }
      return
    }
    if (action === ACTIONS.EXPORT_CATEGORY) {
      if (id !== CAT_ALL && id !== CAT_UNCATEGORIZED) void import('../composables/domain/useDataIO.js').then((m) => m.exportCategory(id))
      return
    }
    if (action === ACTIONS.MOVE_TO_SPACE) {
      const cat = dataStore.categoryMap[id]
      if (cat) {
        void showConfirm(t('ctx.confirmMoveCategory', { name: cat.name })).then((ok) => {
          if (ok) void loadSpaceMove().then((m) => m.moveCategoryToVault(id))
        })
      }
    }
    if (action === ACTIONS.DELETE) deleteCategory(id)
    return
  }
  if (type === 'attr') {
    if (id === ATTR_IS_GROUP) return
    if (action === ACTIONS.RENAME_ATTR) {
      const attr = useAppStore().attributeMap[id]
      if (attr) {
        const input = window.prompt(t('ctx.renameAttrPrompt'), attr.name)
        if (input && input.trim() && input.trim() !== attr.name) {
          dataStore.renameAttribute(id, input.trim())
          useAppStore().save()
        }
      }
    }
    if (action === ACTIONS.DELETE) deleteAttribute(id)
    return
  }
  if (type === 'group') {
    if (action === ACTIONS.DETAIL) openDetail('group:' + id)
    if (action === ACTIONS.AI_CHAT) {
      ui.attachCardToAi('group', id)
      ui.openAiAssistant()
      return
    }
    if (action === ACTIONS.EDIT) editGroup(id)
    if (action === ACTIONS.ADD_TO_GROUP) {
      // 打开「添加书签或组」Popover（无 trigger 位置时 AddPopover 用默认居中定位）
      ui.addToGid = id
      ui._addPopoverTrigger = null
      ui.overlays.addPopover = true
    }
    if (action === ACTIONS.DELETE) deleteGroup(id)
    if (action === ACTIONS.PIN) { dataStore.togglePin('group', id); debouncedSaveAppData() }
    if (action === ACTIONS.MOVE_TO_CAT) useActionSheetStore().showGroupCategoryPicker(id)
    if (action === ACTIONS.MOVE_TO_SPACE) void loadSpaceMove().then((m) => m.moveGroupsToVault([id]))
    if (action === ACTIONS.SHARE_GROUP) ui.openShareModal('group', id)
    if (action === ACTIONS.FOCUS) toggleGroupFocus(id)
    if (action === ACTIONS.HISTORY) {
      pushNavState()
      ui.historyItemId = id
      ui.historyItemType = 'group'
      ui.panels.history = true
    }
    return
  }
  if (type === 'group-card') {
    if (action === ACTIONS.VISIT) openDetail(id)
    if (action === ACTIONS.EDIT) openBmModal(id)
    if (action === ACTIONS.DELETE) removeBmFromGroup(id, ui.ctxGid!)
    return
  }
  if (type === 'grid-empty') {
    if (action === ACTIONS.ADD_BOOKMARK) openBmModal()
    if (action === ACTIONS.ADD_GROUP) createNoteAndFocus()
    if (action === ACTIONS.MULTI_SELECT) toggleBatchMode()
    return
  }
  if (type === 'rail-empty') {
    if (action === ACTIONS.ADD_CAT) {
      openCatModal()
      setTimeout(() => document.getElementById('newCatName')?.focus(), 200)
    }
    return
  }
  // 长按专用兜底：EXPAND（条件项在 buildLongPressItems 已过滤，此处仅防御性）
  if (action === ACTIONS.EXPAND) ui.toggleExpanded(id)
}
