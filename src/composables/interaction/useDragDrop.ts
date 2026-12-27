/**
 * useDragDrop — 拖放交互
 * 管理卡片拖拽排序、拖入组、拖到详情面板等交互。
 * 从 drag.js 完整迁入。
 */
import { onMounted, onUnmounted } from 'vue'
import { displayText } from '../../utils.js'
import { PAYLOAD_KEY, DRAG_SRC_DETAIL, CAT_ALL, CAT_UNCATEGORIZED } from '../../config/constants.js'
import { toast } from '../../lib/toast.js'
import { t } from '../../i18n/index.js'
import { saveGroupBody, syncGroupBookmarks, addToGroupDirect, addGroupRefToGroup, removeFromSrcGroup } from '../domain/useGroup.js'
import { inlineCardHTML, groupRefCardHTML } from '../useInlineCard.js'
import { openDetail } from '../ui/useUI.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { saveAppData, debouncedSaveAppData } from '../../stores/app.js'
import { EditorManager } from '../../lib/editor.js'
import { getDragHintText } from '../../lib/dragHint.js'
import { collectDescendantIds } from '../../lib/collectSubIds.js'
import type { DragHintPayload } from '../../lib/dragHint.js'
import type { Bookmark, SiblingGroup } from '../../types.js'
import { _samePinStatus, _swapAndMarkDirty } from '../../lib/dragSwap.js'
export { _samePinStatus, _swapAndMarkDirty, _onDragStart, _onDragOver, _onDrop, _onDragEnd, handleAiChatDrop }

type DragPayload = DragHintPayload

interface InsertPos {
  gid: string
  pos: number
}

// ── 拖拽辅助 ──
/**
 * 拖影：图标 + 标题的小卡片，由系统贴着光标画，不经过网页主线程，页面再忙也不掉队。
 * 浏览器在 dragstart 结束时截取它，之后即可移除。
 */
function setDragImage(e: DragEvent, el: Element, payload: DragPayload) {
  const id = payload.id.replace(/^group:/, '')
  const title = payload.id === id ? displayText(_findBm(id)?.title) : displayText(_findGroup(id)?.name)
  const chip = _overlay('drag-chip')
  const inner = chip.appendChild(document.createElement('div'))
  const icon = el.querySelector('img')
  if (icon?.complete && icon.naturalWidth) inner.appendChild(icon.cloneNode() as HTMLImageElement).className = ''
  inner.appendChild(document.createElement('span')).textContent = title || '…'
  e.dataTransfer!.setDragImage(chip, 0, 0)
  setTimeout(() => chip.remove())
}
function dragPayload(e: DragEvent): DragPayload | null { try { return JSON.parse(e.dataTransfer!.getData(PAYLOAD_KEY)); } catch (_) { return null; } }

/**
 * 交换两项位置。按名称 / 时间 / 常用排序时位置由规则决定，笔记置顶时笔记总在书签前面，
 * 这两种情况换了刷新也会还原，故不换；
 * 只是想换位的拖动给出提示，从笔记或暂存区拖出的已经完成移出，不再提示。
 */
function _trySwap(p: DragPayload, a: Bookmark | SiblingGroup, b: Bookmark | SiblingGroup): boolean {
  const { sortMode, groupsOnTop } = useUIStore()
  if (sortMode && sortMode !== 'order') {
    if (!p.srcGid) toast(t('msg.reorderNeedsCustomSort'), false)
    return false
  }
  if (groupsOnTop && 'bookmarkIds' in a !== 'bookmarkIds' in b) {
    if (!p.srcGid) toast(t('msg.groupsOnTopNotice'), false)
    return false
  }
  return _swapAndMarkDirty(a, b)
}

// ── DOM 元素交换 ──
function swapCardsDOM(a: string | Element, b: string | Element) {
  const elA = typeof a === 'string' ? document.querySelector(a) : a
  const elB = typeof b === 'string' ? document.querySelector(b) : b
  if (!elA || !elB || elA === elB) return
  const parent = elA.parentNode!
  const nextA = elA.nextSibling, nextB = elB.nextSibling
  if (nextA === elB) { parent.insertBefore(elB, elA) }
  else if (nextB === elA) { parent.insertBefore(elA, elB) }
  else { parent.insertBefore(elA, nextB); parent.insertBefore(elB, nextA) }
}

// Module-level drag state (not reactive, not in LV — transient drag operation state)
let _dragOverEl: Element | null = null
let _catDragId: string | null = null
let _detailDragIdx: number | null = null
let _currentDragPayload: DragPayload | null = null

// 拖拽插入光标指示器与悬浮提示。dragover 触发得比屏幕刷新密得多（高回报率鼠标每帧可达数次），
// 而量插入位置会强制排版：每帧只画最后一次；元素常驻、位置走 transform，避免反复增删节点引起重排。
let _dragCursor: HTMLDivElement | null = null
let _dragHint: HTMLDivElement | null = null
let _lastInsertPos: InsertPos | null = null // dragover 时量出的插入位置，组内重排落下时沿用
let _frame = 0
let _nextPaint: (() => void) | null = null

/** 首次立即画（不增加延迟），同一帧内的后续更新合并到下一帧 */
function _paintDrag(paint: () => void) {
  if (_frame) { _nextPaint = paint; return }
  paint()
  _frame = requestAnimationFrame(() => {
    _frame = 0
    const next = _nextPaint
    _nextPaint = null
    if (next) _paintDrag(next)
  })
}
function _cancelPaint() {
  if (_frame) cancelAnimationFrame(_frame)
  _frame = 0
  _nextPaint = null
}

function _overlay(cls: string): HTMLDivElement {
  const el = document.createElement('div')
  el.className = cls
  document.body.appendChild(el)
  return el
}
function _showDragCursor(x: number, y: number) {
  _dragCursor ??= _overlay('drag-cursor')
  _dragCursor.style.transform = `translate3d(${x - 1}px,${y}px,0)`
  _dragCursor.classList.add('visible')
}
function _hideDragCursor() { _dragCursor?.classList.remove('visible') }

// ── 拖拽悬浮提示（文案逻辑见 lib/dragHint.ts）──
function _showDragHint(text: string, x: number, y: number) {
  _dragHint ??= _overlay('drag-hint')
  if (_dragHint.textContent !== text) _dragHint.textContent = text
  _dragHint.style.transform = `translate3d(${x + 12}px,${y - 24}px,0)`
  _dragHint.hidden = false
}
function _hideDragHint() { if (_dragHint) _dragHint.hidden = true }

/** 拖拽结束：连同元素一起清掉 */
function _removeOverlays() {
  _cancelPaint()
  _dragCursor?.remove(); _dragCursor = null
  _dragHint?.remove(); _dragHint = null
}

/** 量出插入位置（会触发排版，须在写样式之前调用） */
function _measureInsert(body: Element, clientX: number, clientY: number): { x: number; y: number } | null {
  _lastInsertPos = null
  const gid = (body as HTMLElement).dataset.gid
  const ed = gid && EditorManager.get(gid)
  if (!gid || !ed) return null
  try {
    const at = ed.view.posAtCoords({ left: clientX, top: clientY })
    if (at) _lastInsertPos = { gid, pos: at.pos }
    const c = at && ed.view.coordsAtPos(at.pos)
    return c ? { x: c.left, y: (c.top + c.bottom) / 2 - 10 } : null
  } catch (_) {
    return null
  }
}

/** 更新提示文案与插入光标；body 为空表示此处没有插入光标 */
function _paintFeedback(e: DragEvent, target: Element | null, body: Element | null) {
  const { clientX, clientY } = e
  _paintDrag(() => {
    const at = body && _measureInsert(body, clientX, clientY)
    const text = target && _currentDragPayload ? getDragHintText(target, _currentDragPayload) : ''
    if (at) _showDragCursor(at.x, at.y)
    else _hideDragCursor()
    if (text) _showDragHint(text, clientX, clientY)
    else _hideDragHint()
  })
}

// Helpers: O(1) lookup via store getter
function _findBm(id: string): Bookmark | undefined { return useDataStore().bookmarkMap[id] }
function _findGroup(id: string): SiblingGroup | undefined { return useDataStore().groupMap[id] }

function _initDrag(e: DragEvent, el: Element, payload: DragPayload, addDragImage = true) {
  _currentDragPayload = payload
  // 从图标上开始拖时，浏览器已自带图片的链接与 HTML：清掉，免得被当成外部内容
  e.dataTransfer!.clearData?.()
  e.dataTransfer!.setData(PAYLOAD_KEY, JSON.stringify(payload))
  e.dataTransfer!.effectAllowed = 'all'
  if (addDragImage) setDragImage(e, el, payload)
  el.classList.add('dragging')
  if (payload.type !== 'detail' && payload.srcGid !== DRAG_SRC_DETAIL && payload.type !== 'cat') {
    document.body.classList.add('is-dragging-card')
    try { useUIStore().isDraggingCard = true } catch (_) { /* store 未就绪 */ }
  }
}

function _onDragStart(e: DragEvent) {
  const ui = useUIStore()
  if (ui.batchMode) { e.preventDefault(); return; }
  _currentDragPayload = null;
  // 详情面板内的卡片杀在所有 .card / .group-card / .group-inline-card 判定之前：
  // 详情面板卡片被 .detail-card-wrap 包裹，但其内部 BookmarkCard(.card)/GroupCard(.group-card)
  // 子元素会先命中下方 bm/group 分支产 type:'bm'/type:'group'，绕过 type:'detail' 的安全默认拒，
  // 导致 (a) 详情内重排走 handleDetailCardDrop（只接 type:'detail'）永不生效、
  // (b) 拖组卡落另一组走 addGroupRefToGroup 污染目标组 notes（审计 HIGH）、
  // (c) 拖书签卡落非详情区误改全局 order 并触发云同步（审计 MEDIUM）。
  // type:'detail' 的卡在 drop 端仅能：面板内重排（handleDetailCardDrop）或拖到面板外摘除（handleGridDrop），
  // 其余落点由各 handler 的 `!== 'bm'` / `!== 'detail'` 守卫主动拒绝 —— 这正是设计的安区。
  const dCard = (e.target as HTMLElement).closest('.detail-card-wrap[data-didx]');
  if (dCard) {
    _detailDragIdx = parseInt((dCard as HTMLElement).dataset.didx!);
    const rawId = (dCard as HTMLElement).dataset.bmId!;
    const isGroup = rawId.startsWith('group:');
    _initDrag(e, dCard, {
      type: isGroup ? 'group' : 'bm',
      id: rawId,
      srcGid: DRAG_SRC_DETAIL,
    });
    return;
  }
  const bmCard = (e.target as HTMLElement).closest('.card[data-id]:not(.group-card)');
  if (bmCard) {
    const id = (bmCard as HTMLElement).dataset.id!;
    const gc = bmCard.closest('.group-card');
    const srcGid = gc ? (gc as HTMLElement).dataset.groupId : null;
    _initDrag(e, bmCard, { type: 'bm', id, srcGid });
    return;
  }
  const inlineCard = (e.target as HTMLElement).closest('.group-inline-card[data-bm-id]');
  if (inlineCard) {
    const id = inlineCard.getAttribute('data-bm-id')!;
    const gc = inlineCard.closest('.group-card');
    const srcGid = gc ? (gc as HTMLElement).dataset.groupId : null;
    _initDrag(e, inlineCard, { type: 'bm', id, srcGid });
    return;
  }
  const gCard = (e.target as HTMLElement).closest('.group-card[data-group-id]');
  if (gCard) {
    const gid = (gCard as HTMLElement).dataset.groupId!;
    const parentGc = gCard.parentElement ? gCard.parentElement.closest('.group-card') : null;
    const srcGid = parentGc ? (parentGc as HTMLElement).dataset.groupId : null;
    _initDrag(e, gCard, { type: 'group', id: 'group:' + gid, srcGid });
    return;
  }
  const rItem = (e.target as HTMLElement).closest('.rail-item[draggable="true"]');
  if (rItem) {
    _catDragId = (rItem as HTMLElement).dataset.catId!;
    _initDrag(e, rItem, { type: 'cat', id: _catDragId }, false);
    return;
  }
}

function _onDragEnd() { clearDragState(); }

function _onDragOver(e: DragEvent) {
  let target = (e.target as HTMLElement).closest('.card, .group-body, .group-card-head, .detail-card-wrap, .rail-item, #detailPanel, #btnToggleDetail, #cardGrid, #stagingDock, #edgeStagingSidebar, .edge-staging-drop-zone, #aiWorkspace, .ai-workspace, .ai-capsule-input-container');
  if (!target && _currentDragPayload?.srcGid === DRAG_SRC_DETAIL) {
    target = (e.target as HTMLElement).closest('#panelContent, .panel-main-inner, .panel-main, #aiWorkspace, .ai-workspace');
  }
  // 分类拖拽：可落入 AI 工作台或 rail-item（重排）
  if (_currentDragPayload?.type === 'cat') {
    const aiTarget = (target as HTMLElement)?.closest?.('#detailPanel, #btnToggleDetail, #aiWorkspace, .ai-workspace, .ai-capsule-input-container');
    if (aiTarget) {
      e.preventDefault();
      if (aiTarget !== _dragOverEl) {
        if (_dragOverEl) _dragOverEl.classList.remove('drag-over', 'detail-drag-over', 'rail-drag-over', 'chat-drop-active');
        _dragOverEl = aiTarget;
        aiTarget.classList.add('chat-drop-active');
      }
      _paintFeedback(e, target, null);
      return;
    }
    if (target && target.classList.contains('rail-item')) {
      // Bug C：拖到自身 rail-item 不高亮（drop 端会 no-op）
      const selfCat = (target as HTMLElement).dataset.catId
      if (selfCat && selfCat === _catDragId) {
        if (_dragOverEl) { _dragOverEl.classList.remove('drag-over', 'detail-drag-over', 'rail-drag-over', 'chat-drop-active'); _dragOverEl = null }
      } else {
        e.preventDefault()
        if (target !== _dragOverEl) {
          if (_dragOverEl) _dragOverEl.classList.remove('drag-over', 'detail-drag-over', 'rail-drag-over', 'chat-drop-active')
          _dragOverEl = target
          target.classList.add('rail-drag-over')
        }
      }
    } else {
      if (_dragOverEl) { _dragOverEl.classList.remove('drag-over', 'detail-drag-over', 'rail-drag-over', 'chat-drop-active'); _dragOverEl = null }
    }
    _paintFeedback(e, target, null)
    return
  }
  if (target && target.classList.contains('group-card') && _currentDragPayload && _currentDragPayload.type === 'bm' && _currentDragPayload.srcGid === (target as HTMLElement).dataset.groupId) {
    e.preventDefault();
    const gBody = target.querySelector('.group-body');
    _paintFeedback(e, target, gBody);
    return;
  }
  // 禁止拖拽组到自身（group-body / group-card / group-card-head 均不高亮，与 drop 端的 srcGid===gid 守卫对齐）
  if (target && _currentDragPayload && _currentDragPayload.type === 'group') {
    const srcGid = _currentDragPayload.id.slice(6)
    const tgtGid = target.classList.contains('group-body') ? (target as HTMLElement).dataset.gid
      : target.classList.contains('group-card') ? (target as HTMLElement).dataset.groupId
      : target.classList.contains('group-card-head') ? (target.closest('.group-card') as HTMLElement)?.dataset.groupId
      : null
    if (tgtGid && srcGid === tgtGid) {
      if (_dragOverEl) { _dragOverEl.classList.remove('drag-over', 'detail-drag-over', 'rail-drag-over', 'chat-drop-active'); _dragOverEl = null }
      _paintFeedback(e, target, null)
      return
    }
  }
  if (target !== _dragOverEl) {
    if (_dragOverEl) _dragOverEl.classList.remove('drag-over', 'detail-drag-over', 'rail-drag-over', 'chat-drop-active');
    _dragOverEl = target;
    if (target) {
      e.preventDefault();
      const cls = target.closest('#detailPanel, #aiWorkspace, .ai-workspace, .ai-capsule-input-container') ? 'chat-drop-active' : target.classList.contains('detail-card-wrap') ? 'detail-drag-over' : target.classList.contains('rail-item') ? 'rail-drag-over' : 'drag-over';
      target.classList.add(cls);
    }
  } else if (target) {
    e.preventDefault();
  }
  const gBody = target && target.classList.contains('group-body') ? target : (target && (target as HTMLElement).closest?.('.group-body'))
  // 审计 R24：type:'detail' 卡拖到 .group-body 时画 ProseMirror 插入光标 + 提示"嵌入为内联卡片"，
  // 但 drop 端 handleBodyDrop:308 `if (p.type !== 'bm') return` 早退不真插入——视觉安区泄漏误导用户。
  // dragover 期间对 type:'detail' 跳过 group-body 光标绘制（与 drop 端拒绝对齐）。
  _paintFeedback(e, target, gBody && _currentDragPayload?.type === 'bm' ? gBody : null)
}

function _onDrop(e: DragEvent) {
  // 复用 dragover 期间缓存的目标元素，避免重复 closest() 落点计算（P1）
  const target = _dragOverEl || (e.target as HTMLElement);
  if (_dragOverEl) { _dragOverEl.classList.remove('drag-over', 'detail-drag-over', 'rail-drag-over', 'chat-drop-active'); _dragOverEl = null; }
  _nextPaint?.(); // 还有没画的一次：落点以最后的位置为准
  _removeOverlays();
  const p = dragPayload(e);
  if (!p) { clearDragState(); return; }

  try {

  // 0. 落入 AI 助手对话框、顶栏 AI 按钮或沉浸式 AI 工作台（由 AI 读取此卡片/笔记/分类）
  const aiTarget = (target as HTMLElement)?.closest?.(
    '#aiWorkspace, .ai-workspace, .ai-capsule-input-container, #detailPanel, #btnToggleDetail'
  );
  if (aiTarget) {
    handleAiChatDrop(e, p);
    return;
  }

  const insideStaging = (target as HTMLElement)?.closest?.(
    '#edgeStagingSidebar, .edge-staging-drop-zone, #stagingDock'
  );

  // 1. 暂存区内互相落点（暂存区内重排）
  const dCard = target?.classList.contains('detail-card-wrap') ? target : target?.closest?.('.detail-card-wrap');
  if (dCard && insideStaging && (p.srcGid === DRAG_SRC_DETAIL || p.type === 'detail')) {
    handleDetailCardDrop(e, dCard, p);
    return;
  }

  // 2. 如果源于暂存且落在暂存区底板上，不作任何操作（保留在暂存区）
  if ((p.srcGid === DRAG_SRC_DETAIL || p.type === 'detail') && insideStaging) {
    return;
  }

  // 3. 落入笔记正文（嵌入为内联卡片 / 笔记引用）
  const gBody = target?.classList.contains('group-body') ? target : target?.closest?.('.group-body');
  if (gBody) { handleBodyDrop(e, gBody, p); return; }

  // 4. 落入笔记头部（交换笔记位置 / 将书签排序到此笔记）
  const gHead = target?.classList.contains('group-card-head') ? target : target?.closest?.('.group-card-head');
  if (gHead) { handleGroupHeadDrop(e, gHead, p); return; }

  // 5. 落入笔记卡片（移入笔记）
  const gCard = target?.classList.contains('group-card') ? target : target?.closest?.('.group-card');
  if (gCard) { handleGroupCardDrop(e, gCard, p); return; }

  // 6. 落入普通书签卡片（交换位置）
  const bmCard = target?.classList.contains('card') ? target : target?.closest?.('.card');
  if (bmCard) { handleBmCardDrop(e, bmCard, p); return; }

  // 7. 落入分类侧栏项（移入分类）
  const rItem = target?.classList.contains('rail-item') ? target : target?.closest?.('.rail-item');
  if (rItem) {
    if (p.type === 'bm') {
      handleBmToCatDrop(e, rItem, p);
    } else if (p.type === 'group') {
      handleGroupToCatDrop(e, rItem, p);
    } else if (p.type === 'cat') {
      handleRailDrop(e, rItem);
    }
    return;
  }

  // 8. 拖入暂存区（外部卡片拖入暂存区）
  if (insideStaging) {
    handleDetailPanelDrop(e, p);
    return;
  }

  // 9. 落在主网格或空白区域（拖出暂存区 / 拖出笔记）
  if (
    target?.id === 'cardGrid' ||
    target?.closest?.('#cardGrid') ||
    target?.id === 'panelContent' ||
    target?.closest?.('#panelContent') ||
    target?.classList.contains('panel-main-inner') ||
    target?.closest?.('.panel-main-inner') ||
    target?.classList.contains('panel-main') ||
    target?.closest?.('.panel-main') ||
    (p.srcGid === DRAG_SRC_DETAIL && !insideStaging)
  ) {
    handleGridDrop(e, p);
    return;
  }
  } finally {
    clearDragState();
  }
}

function clearDragState() {
  document.querySelectorAll('.dragging').forEach(function (el) { el.classList.remove('dragging'); });
  document.querySelectorAll('.chat-drop-active').forEach(function (el) { el.classList.remove('chat-drop-active'); });
  document.body.classList.remove('is-dragging-card');
  try { useUIStore().isDraggingCard = false } catch (_) { /* store 未就绪 */ }
  if (_dragOverEl) { _dragOverEl.classList.remove('drag-over', 'detail-drag-over', 'rail-drag-over', 'chat-drop-active'); _dragOverEl = null; }
  _catDragId = null; _detailDragIdx = null; _currentDragPayload = null; _lastInsertPos = null;
  _removeOverlays();
}

function handleBodyDrop(e: DragEvent, body: Element, p: DragPayload) {
  e.preventDefault(); e.stopPropagation();
  body.classList.remove('drag-over');
  if (!p) return;
  const gid = (body as HTMLElement).dataset.gid!;
  const ds = useDataStore();
  const ui = useUIStore();

  if (p.type === 'group') {
    const refGid = p.id.slice(6);
    if (refGid === gid) return;
    if (p.srcGid === DRAG_SRC_DETAIL) {
      const idx = ui.detailCards.indexOf(p.id);
      if (idx >= 0) ui.detailCards.splice(idx, 1);
    }
    addGroupRefToGroup(refGid, gid, e.clientX, e.clientY);
    return;
  }
  if (p.type !== 'bm') return;

  const isRef = p.id && p.id.startsWith('ref:');

  if (p.srcGid && p.srcGid !== DRAG_SRC_DETAIL && p.srcGid !== gid) {
    removeFromSrcGroup(p.srcGid, p.id);
  }
  if (p.srcGid === DRAG_SRC_DETAIL) {
    const idx = ui.detailCards.indexOf(p.id);
    if (idx >= 0) ui.detailCards.splice(idx, 1);
  }

  if (p.srcGid === gid) {
    reorderInlineCard(gid, p.id, e.clientX, e.clientY);
    syncGroupBookmarks(gid);
  } else {
    if (isRef) {
      const src = _findGroup(p.id.slice(4))
      if (!src) return;
      EditorManager.insertAtCoords(gid, groupRefCardHTML(src), e.clientX, e.clientY);
      saveGroupBody(gid);
      saveAppData();
      toast(t('msg.groupRefMoved'));
    } else {
      const sg = _findGroup(gid)
      const b = _findBm(p.id)
      if (!sg || !b) return;
      EditorManager.insertAtCoords(gid, inlineCardHTML(b), e.clientX, e.clientY);
      if (sg.bookmarkIds.indexOf(p.id) === -1) ds.updateGroup(gid, { bookmarkIds: [...sg.bookmarkIds, p.id] });
      saveGroupBody(gid);
      saveAppData();
      toast(t('msg.joinedGroup'));
    }
  }
}

function handleGroupHeadDrop(e: DragEvent, head: Element, p: DragPayload) {
  e.preventDefault(); e.stopPropagation();
  head.classList.remove('drag-over');
  const gid = (head.closest('.group-card') as HTMLElement)?.dataset.groupId;
  if (!gid) return;
  if (p.type === 'group') {
    const srcGid = p.id.slice(6);
    if (srcGid === gid) return;
    const a = _findGroup(srcGid)
    const b = _findGroup(gid)
    if (a && b) {
      if (p.srcGid === DRAG_SRC_DETAIL) {
        const di = useUIStore().detailCards.indexOf(p.id);
        if (di >= 0) useUIStore().detailCards.splice(di, 1);
      }
      if (_trySwap(p, a, b)) {
        debouncedSaveAppData();
        swapCardsDOM('.group-card[data-group-id="' + a.id + '"]', '.group-card[data-group-id="' + b.id + '"]');
      }
    }
  } else if (p.type === 'bm') {
    const bm = _findBm(p.id)
    const sg = _findGroup(gid)
    if (!bm || !sg) return;
    let dirty = false;
    if (p.srcGid && p.srcGid !== DRAG_SRC_DETAIL) { removeFromSrcGroup(p.srcGid, p.id); dirty = true; }
    if (p.srcGid === DRAG_SRC_DETAIL) { const di = useUIStore().detailCards.indexOf(p.id); if (di >= 0) useUIStore().detailCards.splice(di, 1); dirty = true; }
    if (_trySwap(p, bm, sg)) {
      debouncedSaveAppData();
      if (!dirty) { swapCardsDOM('.card[data-id="' + bm.id + '"]:not(.group-card)', '.group-card[data-group-id="' + sg.id + '"]'); }
    } else if (dirty) {
      debouncedSaveAppData(); // 没换位，但已移出原笔记 / 暂存区
    }
  }
}

function handleBmCardDrop(e: DragEvent, card: Element, p: DragPayload) {
  e.preventDefault(); e.stopPropagation();
  card.classList.remove('drag-over');
  const tid = (card as HTMLElement).dataset.id;
  if (p.id === tid) return;

  if (p.srcGid && p.srcGid !== DRAG_SRC_DETAIL) {
    const onGroup = (e.target as HTMLElement).closest('.group-card');
    if (!onGroup || (onGroup as HTMLElement).dataset.groupId !== p.srcGid) {
      removeFromSrcGroup(p.srcGid, p.id);
      debouncedSaveAppData();
      toast(t('msg.movedOutOfGroup'));
    }
  }

  if (p.type === 'group') {
    const sg = _findGroup(p.id.slice(6))
    const bm = _findBm(tid!)
    if (sg && bm && !bm.parentId) {
      if (p.srcGid === DRAG_SRC_DETAIL) {
        const di = useUIStore().detailCards.indexOf(p.id);
        if (di >= 0) useUIStore().detailCards.splice(di, 1);
      }
      if (_trySwap(p, sg, bm)) {
        debouncedSaveAppData();
        swapCardsDOM('.group-card[data-group-id="' + sg.id + '"]', '.card[data-id="' + bm.id + '"]:not(.group-card)');
      }
    }
    return;
  }

  if (p.type !== 'bm') return;

  const a = _findBm(p.id)
  const b = _findBm(tid!)
  if (a && b) {
    if (a.parentId === b.parentId) {
      if (p.srcGid === DRAG_SRC_DETAIL) {
        const di = useUIStore().detailCards.indexOf(p.id);
        if (di >= 0) useUIStore().detailCards.splice(di, 1);
      }
      if (_trySwap(p, a, b)) {
        debouncedSaveAppData();
        swapCardsDOM('.card[data-id="' + a.id + '"]:not(.group-card)', '.card[data-id="' + b.id + '"]:not(.group-card)');
      }
    } else if (p.srcGid === DRAG_SRC_DETAIL && a.parentId && !b.parentId) {
      const ds = useDataStore();
      ds.updateBookmark(a.id, { parentId: null });
      debouncedSaveAppData();
      const di = useUIStore().detailCards.indexOf(p.id);
      if (di >= 0) useUIStore().detailCards.splice(di, 1);
      if (_trySwap(p, a, b)) {
        swapCardsDOM('.card[data-id="' + a.id + '"]:not(.group-card)', '.card[data-id="' + b.id + '"]:not(.group-card)');
      }
    } else {
      toast(t('msg.onlySameLevelReorder'), false);
    }
  }
}

function handleGroupCardDrop(e: DragEvent, card: Element, p: DragPayload) {
  e.preventDefault(); e.stopPropagation();
  card.classList.remove('drag-over');
  const gid = (card as HTMLElement).dataset.groupId;
  if (!gid) return;

  if (p.type === 'group') {
    const srcGid = p.id.slice(6);
    if (srcGid === gid) return;
    if (p.srcGid === DRAG_SRC_DETAIL) {
      const di = useUIStore().detailCards.indexOf(p.id);
      if (di >= 0) useUIStore().detailCards.splice(di, 1);
    }
    addGroupRefToGroup(srcGid, gid, e.clientX, e.clientY);
    return;
  }

  if (p.type === 'bm') {
    const isRef = p.id && p.id.startsWith('ref:');
    if (isRef) {
      const refGid = p.id.slice(4);
      if (refGid !== gid) {
        if (p.srcGid && p.srcGid !== DRAG_SRC_DETAIL) removeFromSrcGroup(p.srcGid, p.id);
        if (p.srcGid === DRAG_SRC_DETAIL) {
          const di = useUIStore().detailCards.indexOf(p.id);
          if (di >= 0) useUIStore().detailCards.splice(di, 1);
        }
        addGroupRefToGroup(refGid, gid, e.clientX, e.clientY);
      }
      return;
    }
    if (p.srcGid === gid) return;
    if (p.srcGid && p.srcGid !== DRAG_SRC_DETAIL && p.srcGid !== gid) {
      removeFromSrcGroup(p.srcGid, p.id);
    }
    if (p.srcGid === DRAG_SRC_DETAIL) {
      const ui = useUIStore();
      const di = ui.detailCards.indexOf(p.id);
      if (di >= 0) ui.detailCards.splice(di, 1);
    }
    addToGroupDirect(p.id, gid);
    return;
  }
}

function handleDetailCardDrop(e: DragEvent, card: Element, p: DragPayload) {
  e.preventDefault(); e.stopPropagation();
  card.classList.remove('detail-drag-over');
  if (p.type !== 'detail' && p.srcGid !== DRAG_SRC_DETAIL) return;
  const ui = useUIStore();
  const toIdx = parseInt((card as HTMLElement).dataset.didx!);
  if (_detailDragIdx == null || _detailDragIdx === toIdx) return;
  const tmp = ui.detailCards[_detailDragIdx];
  ui.detailCards[_detailDragIdx] = ui.detailCards[toIdx];
  ui.detailCards[toIdx] = tmp;
}

function handleAiChatDrop(e: DragEvent, p: DragPayload) {
  e.preventDefault();
  if (!p) return;
  const ui = useUIStore();
  const ds = useDataStore();

  let cardType: 'bm' | 'group' | 'cat' = 'bm';
  let rawId = p.id;
  if (p.type === 'cat') {
    cardType = 'cat';
  } else if (p.type === 'group' || rawId.startsWith('group:')) {
    cardType = 'group';
    rawId = rawId.replace(/^group:/, '');
  }

  ui.attachCardToAi(cardType, rawId);

  let title = '';
  if (cardType === 'cat') {
    title = ds.categoryMap[rawId]?.name || '';
  } else if (cardType === 'group') {
    title = ds.groupMap[rawId]?.name || '';
  } else {
    title = ds.bookmarkMap[rawId]?.title || '';
  }
  const label = title || (cardType === 'cat' ? t('nav.categories') : cardType === 'group' ? t('cards.note') : t('cards.bookmark'));
  toast(t('ai.cardAttached', { title: label }), true);
}

function handleDetailPanelDrop(e: DragEvent, p: DragPayload) {
  e.preventDefault();
  if (p.srcGid === DRAG_SRC_DETAIL) return;
  const ui = useUIStore();
  if (p.type === 'group') {
    if (ui.detailCards.indexOf(p.id) === -1) ui.detailCards.push(p.id);
  } else {
    if (p.srcGid) { removeFromSrcGroup(p.srcGid, p.id); debouncedSaveAppData(); }
    openDetail(p.id);
  }
}

function handleGridDrop(e: DragEvent, p: DragPayload) {
  e.preventDefault();
  if (!p) return;
  const ui = useUIStore();
  if (p.srcGid === DRAG_SRC_DETAIL) {
    const di = ui.detailCards.indexOf(p.id);
    if (di >= 0) {
      ui.detailCards.splice(di, 1);
      toast(t('staging.removedFromShelf'));
    }
  } else if (p.type !== 'group' && p.srcGid && removeFromSrcGroup(p.srcGid, p.id)) {
    debouncedSaveAppData(); toast(t('msg.movedOutOfGroup'));
  }
}

function handleRailDrop(e: DragEvent, item: Element) {
  e.preventDefault();
  item.classList.remove('rail-drag-over');
  if (!_catDragId) return;
  const ds = useDataStore();
  const targetId = (item as HTMLElement).dataset.catId;
  if (!targetId || _catDragId === targetId || targetId === CAT_ALL || targetId === CAT_UNCATEGORIZED || _catDragId === CAT_ALL || _catDragId === CAT_UNCATEGORIZED) return;
  const next = ds.categories.slice();
  const srcIdx = next.findIndex(function (c) { return c.id === _catDragId; });
  const tgtIdx = next.findIndex(function (c) { return c.id === targetId; });
  if (srcIdx < 0 || tgtIdx < 0) return;
  const src = next.splice(srcIdx, 1)[0];
  next.splice(tgtIdx, 0, src);
  // B-11：统一走 reorderCategories（写 order + updatedAt + trackChange），否则远端 pull 因
  // updatedAt 未变而丢弃顺序，或仅脏标记不记 changedFields。
  ds.reorderCategories(next);
  debouncedSaveAppData();
}

function handleBmToCatDrop(e: DragEvent, item: Element, p: DragPayload) {
  e.preventDefault();
  item.classList.remove('rail-drag-over');
  const targetCatId = (item as HTMLElement).dataset.catId;
  if (!targetCatId || targetCatId === CAT_ALL) return;
  const ds = useDataStore();
  const bm = _findBm(p.id);
  if (!bm) return;
  const newCatId = targetCatId === CAT_UNCATEGORIZED ? CAT_UNCATEGORIZED : targetCatId;
  if (p.srcGid === DRAG_SRC_DETAIL) {
    const di = useUIStore().detailCards.indexOf(p.id);
    if (di >= 0) useUIStore().detailCards.splice(di, 1);
  }
  if (bm.categoryId === newCatId) return;
  // 级联移动子书签：将父书签及所有后代子书签一并更新至新分类
  const ids = collectDescendantIds(pid => ds.childrenMap?.[pid], bm.id);
  for (const id of ids) {
    const b = ds.bookmarkMap?.[id];
    if (b && b.categoryId !== newCatId) {
      ds.updateBookmark(id, { categoryId: newCatId });
    }
  }
  debouncedSaveAppData();
  const catName = displayText(ds.categoryMap?.[newCatId]?.name) || (newCatId === CAT_UNCATEGORIZED ? t('cat.uncategorized') : (ds.categoryMap?.[newCatId]?.name || newCatId))
  toast(t('msg.movedToCategory', { name: catName }));
}

function handleGroupToCatDrop(e: DragEvent, item: Element, p: DragPayload) {
  e.preventDefault();
  item.classList.remove('rail-drag-over');
  const targetCatId = (item as HTMLElement).dataset.catId;
  if (!targetCatId || targetCatId === CAT_ALL) return;
  const ds = useDataStore();
  const gid = p.id.startsWith('group:') ? p.id.slice(6) : p.id;
  const group = ds.groupMap[gid];
  if (!group) return;
  const newCatId = targetCatId === CAT_UNCATEGORIZED ? CAT_UNCATEGORIZED : targetCatId;
  if (p.srcGid === DRAG_SRC_DETAIL) {
    const di = useUIStore().detailCards.indexOf(p.id);
    if (di >= 0) useUIStore().detailCards.splice(di, 1);
  }
  if (group.categoryId === newCatId) return;
  ds.updateGroup(gid, { categoryId: newCatId });
  debouncedSaveAppData();
  const catName = displayText(ds.categoryMap[newCatId]?.name) || (newCatId === CAT_UNCATEGORIZED ? t('cat.uncategorized') : (ds.categoryMap[newCatId]?.name || newCatId))
  toast(t('msg.movedToCategory', { name: catName }));
}

function reorderInlineCard(gid: string, bmId: string, clientX: number, clientY: number) {
  const ed = EditorManager.get(gid);
  if (!ed) return;
  const isRef = bmId && bmId.startsWith('ref:')
  const refGid = isRef ? bmId.slice(4) : null
  let nodePos: number | null = null;
  ed.state.doc.descendants(function (node, pos) {
    if (!node.attrs) return true
    if (isRef && node.attrs['data-ref-gid'] === refGid) { nodePos = pos; return false; }
    if (!isRef && node.attrs['data-bm-id'] === bmId) { nodePos = pos; return false; }
    return true
  });
  if (nodePos === null) return;
  const node = ed.state.doc.nodeAt(nodePos);
  if (!node) return;
  const data = isRef ? _findGroup(refGid!) : _findBm(bmId)
  if (!data) return;
  const html = isRef ? groupRefCardHTML(data as SiblingGroup) : inlineCardHTML(data as Bookmark);
  const $nodePos = ed.state.doc.resolve(nodePos);
  const paragraphPos = $nodePos.depth >= 1 ? $nodePos.before($nodePos.depth) : null;
  const cachedPos = (_lastInsertPos && _lastInsertPos.gid === gid) ? _lastInsertPos.pos : null;
  ed.chain().deleteRange({ from: nodePos, to: nodePos + node.nodeSize }).run();
  const paragraph = paragraphPos !== null ? ed.state.doc.nodeAt(paragraphPos) : null;
  if (paragraphPos !== null && paragraph && paragraph.type.name === 'paragraph' && paragraph.content.size === 0 && ed.state.doc.content.childCount > 1) {
    ed.chain().deleteRange({ from: paragraphPos, to: paragraphPos + 1 }).run();
  }
  if (cachedPos !== null) {
    let adjustedPos = cachedPos;
    if (cachedPos > nodePos) adjustedPos -= node.nodeSize;
    adjustedPos = Math.min(adjustedPos, ed.state.doc.content.size - 1);
    ed.chain().insertContentAt(Math.max(adjustedPos, 0), html).run();
  } else {
    EditorManager.insertAtCoords(gid, html, clientX, clientY);
  }
  saveGroupBody(gid);
  saveAppData();
}

export function useDragDrop() {
  const onVisibilityChange = () => { if (document.visibilityState === 'hidden') clearDragState() }
  const onBlur = () => clearDragState()

  const onKeyDown = (e: KeyboardEvent) => { if (e.key === 'Escape') clearDragState() }
  const onMouseUp = () => {
    try { if (useUIStore().isDraggingCard) clearDragState() } catch (_) { /* store unready */ }
  }

  onMounted(() => {
    document.addEventListener('dragstart', _onDragStart)
    document.addEventListener('dragend', _onDragEnd)
    window.addEventListener('dragend', _onDragEnd)
    document.addEventListener('keydown', onKeyDown)
    window.addEventListener('mouseup', onMouseUp)
    document.addEventListener('dragover', _onDragOver)
    document.addEventListener('drop', _onDrop)
    document.addEventListener('visibilitychange', onVisibilityChange)
    window.addEventListener('blur', onBlur)
  })

  onUnmounted(() => {
    document.removeEventListener('dragstart', _onDragStart)
    document.removeEventListener('dragend', _onDragEnd)
    window.removeEventListener('dragend', _onDragEnd)
    document.removeEventListener('keydown', onKeyDown)
    window.removeEventListener('mouseup', onMouseUp)
    document.removeEventListener('dragover', _onDragOver)
    document.removeEventListener('drop', _onDrop)
    document.removeEventListener('visibilitychange', onVisibilityChange)
    window.removeEventListener('blur', onBlur)
    clearDragState()
  })
}
