<template>
  <Transition name="btt">
    <button
      v-show="visible" type="button" class="back-to-top"
      :title="t('common.backToTop')" :aria-label="t('common.backToTop')"
      @click="toTop" v-html="I.chevronUp"
    ></button>
  </Transition>
</template>

<script setup lang="ts">
/**
 * BackToTop — 内容区右下角的悬浮「回到顶部」按钮。
 * 须与 .panel-content 同级放置：滚动的是那个容器，不是 window。
 */
import { ref, onMounted, onBeforeUnmount, getCurrentInstance } from 'vue'
import { I } from '../../config/icons.js'
import { t } from '../../i18n/index.js'

/** 滚过这么多像素才出现，约两三排卡片 */
const SHOW_AFTER = 400

const visible = ref(false)
const instance = getCurrentInstance()
let scroller: HTMLElement | null = null

function onScroll() {
  visible.value = !!scroller && scroller.scrollTop > SHOW_AFTER
}

function toTop() {
  const reduce = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches
  scroller?.scrollTo({ top: 0, behavior: reduce ? 'auto' : 'smooth' })
}

onMounted(() => {
  // $el 是 Transition 渲染出的按钮（v-show，始终在 DOM 里）
  scroller = (instance?.proxy?.$el as HTMLElement).parentElement?.querySelector<HTMLElement>('.panel-content') ?? null
  scroller?.addEventListener('scroll', onScroll, { passive: true })
  onScroll()
})

onBeforeUnmount(() => scroller?.removeEventListener('scroll', onScroll))
</script>

<style scoped>
.back-to-top{
  position:absolute;right:20px;bottom:20px;z-index:var(--z-bar);
  width:40px;height:40px;padding:0;border-radius:50%;
  display:flex;align-items:center;justify-content:center;
  border:1px solid var(--border);
  background:var(--surface);color:var(--text);
  box-shadow:0 4px 14px rgba(0,0,0,.16);
  cursor:pointer;
  transition:opacity .2s ease,transform .2s ease,border-color .15s ease,color .15s ease;
}
.back-to-top :deep(svg){width:20px;height:20px}
.back-to-top:hover{border-color:var(--accent);color:var(--accent)}
.back-to-top:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
.btt-enter-from,.btt-leave-to{opacity:0;transform:translateY(8px)}
@media (prefers-reduced-motion:reduce){.back-to-top{transition:none}}
@media (max-width:768px){.back-to-top{right:14px;bottom:calc(14px + env(safe-area-inset-bottom,0px))}}
</style>

<style>
/* 批量底栏压在内容区底部时，按钮上移让位 */
.panel-main-inner:has(.batch-bottom.show) .back-to-top{bottom:80px}
/* 窄屏页脚下方留出按钮的位置，滚到底时不盖住末尾卡片的菜单键和备案号 */
@media (max-width:768px){
  .panel-content-stage:has(> .back-to-top) .site-beian{padding-bottom:calc(64px + env(safe-area-inset-bottom,0px))}
}
</style>
