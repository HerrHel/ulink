/**
 * extPanel.ts — 浏览器扩展侧边栏模式的运行时状态
 *
 * 协议与判定见 src/lib/extPanel.ts，消息收发与保存编排见 composables/useExtPanel.ts。
 */
import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { ExtCaps, ExtTabInfo } from '../lib/extPanel.js'

export const useExtPanelStore = defineStore('extPanel', () => {
  /** 是否处于扩展侧栏模式（被扩展 iframe 嵌入的 /app?mode=panel） */
  const active = ref(false)
  /** 扩展推来的当前标签页；null = 内部页 / 尚未收到 */
  const tab = ref<ExtTabInfo | null>(null)
  /** 当前页已收藏时对应的书签 ID */
  const matchedId = ref<string | null>(null)
  /** 扩展能力与授权状态；2.0 扩展不推送，保持默认（不支持「保存网站密码」） */
  const caps = ref<ExtCaps>({
    siteCredentials: false, granted: false, version: '',
    browserBookmarks: false, webAssist: false, webAssistOn: false, webAssistHidden: 0,
  })
  /** 已请求浏览器授权、等待扩展回报结果 */
  const consentPending = ref(false)
  /** 已请求读取浏览器书签、等待扩展回报 */
  const bookmarksPending = ref(false)
  /** 已请求开关划词保存、等待扩展回报 */
  const assistPending = ref(false)
  const captionsPending = ref(false)
  /** 侧栏阅读弹窗当前查看的书签 ID */
  const readerBookmarkId = ref<string | null>(null)
  return { active, tab, matchedId, caps, consentPending, bookmarksPending, assistPending, captionsPending, readerBookmarkId }
})
