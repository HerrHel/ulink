/**
 * GroupEditor（TipTap）异步分包的统一外壳。
 *
 * 分包没到之前用 GroupNotesPlaceholder 把笔记正文静态只读渲染出来，避免弱网下
 * 聚焦态 / 宫格卡片长时间空白；分包加载失败时同样退回只读正文，而不是一片空。
 * groupId 等 props 会经外壳的透传 attrs 落到占位组件上。
 */
import { defineAsyncComponent, type Component } from 'vue'
import GroupNotesPlaceholder from './GroupNotesPlaceholder.vue'

/** 超过这个时长分包仍未就绪才显示占位，快网下不闪一下 */
export const GROUP_EDITOR_LOADING_DELAY = 150

export function createAsyncGroupEditor(loader: () => Promise<Component | { default: Component }>) {
  return defineAsyncComponent({
    loader,
    loadingComponent: GroupNotesPlaceholder,
    errorComponent: GroupNotesPlaceholder,
    delay: GROUP_EDITOR_LOADING_DELAY,
  })
}
