import { useUIStore } from '../../stores/ui.js'

export interface NavState {
  curCat: string
  focusedGroupId: string | null
  detailPanelOpen: boolean
  bm: boolean
  groupEdit: boolean
  cat: boolean
  attr: boolean
  quickLook?: boolean
  // 面板类叠加层：与 modal 一样支持「打开前 push、后退关」语义。
  // 原实现不含这些 → 打开 settings/trash/deadLinks/shortcutHelp/history 时未 push，
  // 用户后退无法关面板（只能点关闭按钮/Esc）。
  settings: boolean
  trash: boolean
  deadLinks: boolean
  shortcutHelp: boolean
  // E3-001：版本历史与 settings/trash 同语义
  history: boolean
  // A4-007：反馈弹窗
  feedback: boolean
  messages?: boolean | string
}

export function captureNavState(): NavState {
  const ui = useUIStore()
  // 可选链防御：测试 mock 可能给 partial 的 panels/overlays，store 迁移期也可能缺字段。
  return {
    curCat: ui.curCat,
    focusedGroupId: ui.focusedGroupId,
    detailPanelOpen: ui.panels?.detail || false,
    bm: ui.modals?.bookmark || false,
    groupEdit: ui.modals?.groupEdit || false,
    cat: ui.modals?.category || false,
    attr: ui.modals?.attribute || false,
    settings: ui.panels?.settings || false,
    trash: ui.panels?.trash || false,
    deadLinks: ui.overlays?.deadLinks || false,
    shortcutHelp: ui.panels?.shortcutHelp || false,
    history: ui.panels?.history || false,
    feedback: ui.overlays?.feedback || false,
    messages: ui.overlays?.messages || false,
    quickLook: ui.modals?.quickLook || false,
  }
}

export function pushNavState() {
  history.pushState(captureNavState(), '')
}
