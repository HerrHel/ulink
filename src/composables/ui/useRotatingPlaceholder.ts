/**
 * useRotatingPlaceholder.ts — AI 输入框使用技巧温润轮播钩子
 *
 * 核心设计：
 * 1. 启发式使用技巧轮播（Prompt Starters / Feature Discovery）：
 *    轮播展示包括「视频灵感收割与深度提炼」、「自然语言整理书签」、「工作台搭建」、「拖拽卡片引用」等核心特性；
 * 2. 交互尊重：输入框获得焦点 (focused) 或已有输入内容时自动暂停轮播，失去焦点且内容为空时恢复轮播；
 * 3. 双语自适应：跟随当前系统语言自动输出对应中英文案；
 * 4. 资源自清：组件卸载时自动清理定时器，杜绝内存泄漏。
 */

import { ref, watch, computed, onMounted, onUnmounted, getCurrentInstance, type Ref } from 'vue'
import { getLocale } from '../../i18n/index.js'

export interface RotatingTipItem {
  zh: string
  en: string
}

export const WORKSPACE_TIPS: readonly RotatingTipItem[] = [
  {
    zh: '粘贴视频链接，提取标题/简介/字幕里出现的网站并整理笔记…',
    en: 'Paste a video link to extract sites from its title/description/subtitles...',
  },
  {
    zh: '向与链提问，或拖拽卡片到此处直接引用…',
    en: 'Ask ulink anything, or drop cards here to mention...',
  },
  {
    zh: '输入“整理所有未分类书签”，一键智能归类到对应目录…',
    en: 'Try "organize uncategorized bookmarks" to auto-categorize...',
  },
  {
    zh: '输入“整理所有学习相关书签”，一键智能归类到对应分类…',
    en: 'Try "organize all my study bookmarks" to auto-group them...',
  },
]

export function useRotatingPlaceholder(options: {
  enabled?: Ref<boolean>
  isFocused?: Ref<boolean>
  hasContent?: Ref<boolean>
  intervalMs?: number
  tips?: readonly RotatingTipItem[]
} = {}) {
  const {
    isFocused,
    hasContent,
    intervalMs = 7500,
    tips = WORKSPACE_TIPS,
  } = options

  const currentIndex = ref(0)
  let timer: ReturnType<typeof setInterval> | null = null

  const isZh = computed(() => getLocale().startsWith('zh'))

  const currentPlaceholder = computed(() => {
    const tip = tips[currentIndex.value] || tips[0]
    return isZh.value ? tip.zh : tip.en
  })

  const inComponent = !!getCurrentInstance()
  const visible = ref(true)
  let stopWatching: (() => void) | undefined
  function syncVisibility() {
    visible.value = document.visibilityState !== 'hidden'
  }
  function clearTimer() {
    if (timer !== null) clearInterval(timer)
    timer = null
  }
  function startRotation() {
    stopRotation()
    if (typeof document !== 'undefined' && inComponent) {
      syncVisibility()
      document.addEventListener('visibilitychange', syncVisibility)
    }
    stopWatching = watch(
      () => visible.value && options.enabled?.value !== false && !isFocused?.value && !hasContent?.value,
      active => {
        clearTimer()
        if (active && tips.length > 1) timer = setInterval(() => {
          currentIndex.value = (currentIndex.value + 1) % tips.length
        }, intervalMs)
      },
      { immediate: true, flush: 'sync' },
    )
  }

  function stopRotation() {
    stopWatching?.()
    stopWatching = undefined
    clearTimer()
    if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', syncVisibility)
  }

  if (getCurrentInstance()) {
    onMounted(startRotation)
    onUnmounted(stopRotation)
  } else {
    startRotation()
  }

  return {
    currentIndex,
    currentPlaceholder,
    startRotation,
    stopRotation,
  }
}
