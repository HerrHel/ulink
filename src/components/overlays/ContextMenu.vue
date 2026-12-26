<template>
  <div class="ctx-menu" id="ctxMenu" v-show="ctx.open && visibleItems.length > 0" role="menu" :aria-label="t('ctx.menu')"
       :style="{ left: pos.x + 'px', top: pos.y + 'px' }">
    <template v-for="(item, i) in visibleItems" :key="item.divider ? 'div-' + i : item.action">
      <div v-if="item.divider" class="ctx-divider" role="separator"></div>
      <button v-else class="ctx-item" :class="{ 'ctx-danger': item.danger }"
              role="menuitem" :data-action="item.action" @click="onItemClick(item.action)">
        {{ item.text }}
      </button>
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, watch, nextTick } from 'vue'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'
import { useContextMenuStore } from '../../stores/contextMenu.js'
import { ACTIONS, ATTR_IS_GROUP } from '../../config/constants.js'
import { MENU_RULES, MENU_ITEMS, dispatchMenuAction, canAddSub, spaceMoveLabel } from '../../lib/menuConfig.js'
import { t } from '../../i18n/index.js'

const ctx = useContextMenuStore()
const uiStore = useUIStore()

// 视口边缘 clamp：contextMenu.show 用 e.clientX/Y 作 left/top，右/下边缘右键时菜单
// 固定定位会溢出视口（右下 1/3 区域高频）。菜单高度随 type 动态（card=6 项、rail-empty=1 项），
// 故在 open 切为 true 后 nextTick 读 #ctxMenu 实际 offsetWidth/Height 反算 clamp，比硬编码更准。
// 对照 AddPopover(useMention 同样 Math.min(innerWidth-innerHeight - 预估)) 做法一致。
const pos = ref({ x: 0, y: 0 })
// 审计 R14：原 watch 仅监听 ctx.open，连续右键不同坐标时 ctx.show 每次更新 x/y 但恒置 open=true，
// open true→true 不触发 → pos 保持第一次坐标，菜单偏位、可能误点错菜单项。改为监听 [open,x,y]：
// open=false 时 menu 不可见读不到尺寸故仍 return；open=true 且 x/y 变化时同 tick 重算 clamp。
watch(() => [ctx.open, ctx.x, ctx.y], async ([open]) => {
  if (!open || !visibleItems.value.length) return
  // 先按原始 clientX/Y 摆位（菜单可见后才能测尺寸）
  pos.value = { x: ctx.x, y: ctx.y }
  await nextTick()
  const el = document.getElementById('ctxMenu')
  if (!el) return
  const w = el.offsetWidth, h = el.offsetHeight
  const margin = 8
  pos.value = {
    x: Math.max(margin, Math.min(ctx.x, window.innerWidth - w - margin)),
    y: Math.max(margin, Math.min(ctx.y, window.innerHeight - h - margin)),
  }
})

// 菜单项由 menuConfig 单一来源驱动（MENU_RULES 顺序 + MENU_ITEMS 文案/危险标记）
const visibleItems = computed(() => {
  const rules = MENU_RULES[ctx.type] || []
  const dataStore = useDataStore()
  const items: Array<{ action: string; text: string; danger?: boolean; divider?: boolean }> = []
  // 上一个「实际显示」项的分组：按可见项比较，被过滤掉的项不会留下孤立或连续的分隔线
  let lastGroup: number | undefined
  for (const entry of rules) {
    // 私密空间内这一项是「移回主页」，虚拟分类没有
    const move = entry.action === ACTIONS.MOVE_TO_SPACE && spaceMoveLabel(ctx.id)
    if (move === '') continue
    // 私密空间内不显示「分享分类」（分享=公开；入口仅主页）
    if (entry.action === ACTIONS.SHARE_CATEGORY && uiStore.curSpace !== 'main') continue
    // 虚拟分类（全部/未分类）不显示「分享分类」「导出分类」
    if ((entry.action === ACTIONS.SHARE_CATEGORY || entry.action === ACTIONS.EXPORT_CATEGORY)
      && (ctx.id === 'all' || ctx.id === 'uncategorized')) continue
    // 添加子网站仅顶层书签（子书签无此能力）
    if (entry.action === ACTIONS.ADD_SUB && !canAddSub(ctx.id)) continue
    if (ctx.type === 'attr' && ctx.id === ATTR_IS_GROUP) continue
    let text = t(move || entry.label || MENU_ITEMS[entry.action]?.label || entry.action)
    // 动态标签：置顶/取消置顶
    if (entry.action === ACTIONS.PIN) {
      const isPinned = ctx.type === 'card'
        ? !!dataStore.bookmarkMap[ctx.id]?.pinnedAt
        : ctx.type === 'group'
          ? !!dataStore.groupMap[ctx.id]?.pinnedAt
          : false
      text = isPinned ? t('ctx.unpin') : t('ctx.pin')
    }
    const group = entry.group ?? 0
    if (lastGroup !== undefined && group !== lastGroup) items.push({ action: '', text: '', divider: true })
    lastGroup = group
    items.push({ action: entry.action, text, danger: entry.danger ?? MENU_ITEMS[entry.action]?.danger })
  }
  return items
})

function onItemClick(action: string) {
  const tid = ctx.id
  const ttype = ctx.type
  ctx.hide()
  dispatchMenuAction(ttype, action, tid)
}

function _onDocClick(e: MouseEvent) { if (!(e.target as HTMLElement).closest('#ctxMenu')) ctx.hide() }
function _onDocScroll() { if (ctx.open) ctx.hide() }

onMounted(() => {
  document.addEventListener('click', _onDocClick)
  window.addEventListener('scroll', _onDocScroll, true)
  window.addEventListener('resize', _onDocScroll)
})

onUnmounted(() => {
  document.removeEventListener('click', _onDocClick)
  window.removeEventListener('scroll', _onDocScroll, true)
  window.removeEventListener('resize', _onDocScroll)
})
</script>
