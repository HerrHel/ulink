<template>
  <div class="modal-mask open" role="dialog" aria-modal="true" :aria-label="t('importGuide.title')" data-testid="lv-import-guide" @mousedown="onMaskMouseDown" @click="onMaskClick">
    <div class="modal">
      <div class="modal-head">
        <h2>{{ t('importGuide.title') }}</h2>
        <button type="button" class="modal-close" :title="t('common.close')" :aria-label="t('common.close')" @click="close" v-html="I.close"></button>
      </div>
      <div class="modal-body">
        <p v-if="ui.touchUi" class="ig-tip">{{ t('importGuide.touchTip') }}</p>
        <p class="ig-label">{{ t('importGuide.pickBrowser') }}</p>
        <div class="ig-tabs">
          <button
            v-for="b in BROWSERS"
            :key="b.id"
            type="button"
            class="ig-tab"
            :class="{ active: current === b.id }"
            :aria-pressed="current === b.id"
            :data-testid="`lv-import-guide-${b.id}`"
            @click="current = b.id"
          >{{ b.name || t('importGuide.other') }}</button>
        </div>
        <ol class="ig-steps">
          <li v-for="(s, i) in steps" :key="i">{{ s }}</li>
        </ol>
        <a
          v-if="current === 'edge' && isDesktopEdge()"
          class="ig-ext"
          :href="EDGE_ADDON_URL"
          target="_blank"
          rel="noopener noreferrer"
        >{{ t('importGuide.edgeExt') }}</a>
      </div>
      <div class="modal-foot">
        <button type="button" class="btn btn-secondary" @click="close">{{ t('common.cancel') }}</button>
        <button ref="chooseRef" type="button" class="btn btn-primary" data-testid="lv-import-guide-choose" @click="choose">{{ t('importGuide.choose') }}</button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { I } from '../../config/icons.js'
import { EDGE_ADDON_URL } from '../../config/urls.js'
import { useMaskClose } from '../../composables/ui/useMaskClose.js'
import { useI18n } from '../../i18n/index.js'
import { isDesktopEdge } from '../../lib/browserEnv.js'
import { importGuideOpen, pickImportFile } from '../../lib/retentionPrompts.js'
import { useUIStore } from '../../stores/ui.js'

type BrowserId = 'chrome' | 'edge' | 'firefox' | 'safari' | 'other'
const BROWSERS: { id: BrowserId; name: string }[] = [
  { id: 'chrome', name: 'Chrome' },
  { id: 'edge', name: 'Edge' },
  { id: 'firefox', name: 'Firefox' },
  { id: 'safari', name: 'Safari' },
  { id: 'other', name: '' },
]

const { t } = useI18n()
const ui = useUIStore()
const chooseRef = ref<HTMLButtonElement | null>(null)

/** 默认选中正在用的浏览器；国产浏览器多数自称 Chrome，认得出的归到「其他」 */
function detectBrowser(): BrowserId {
  const ua = navigator.userAgent
  if (/QQBrowser|MetaSr|QIHU|360SE|360EE|LBBROWSER|UCBrowser|Maxthon|2345Explorer|Quark/i.test(ua)) return 'other'
  if (/\bEdg/.test(ua)) return 'edge'
  if (/Firefox\//.test(ua)) return 'firefox'
  if (/Chrome\//.test(ua)) return 'chrome'
  return /Macintosh.*Safari\//.test(ua) ? 'safari' : 'chrome'
}
const current = ref<BrowserId>(detectBrowser())

const isMac = /Macintosh/.test(navigator.userAgent)
const steps = computed(() => {
  const key = isMac ? '⌘⇧O' : 'Ctrl+Shift+O'
  const own: Record<BrowserId, string[]> = {
    // Mac 上 Chrome 的书签管理器是 ⌥⌘B
    chrome: [t('importGuide.chrome1', { key: isMac ? '⌥⌘B' : key }), t('importGuide.chrome2')],
    edge: [t('importGuide.edge1', { key: isMac ? '⌥⌘B' : key }), t('importGuide.edge2')],
    firefox: [t('importGuide.firefox1', { key }), t('importGuide.firefox2')],
    safari: [t('importGuide.safari1'), t('importGuide.safari2')],
    other: [t('importGuide.other1'), t('importGuide.other2')],
  }
  return [...own[current.value], t('importGuide.last')]
})

function close() { importGuideOpen.value = false }
function choose() {
  close()
  pickImportFile()
}

// 捕获阶段独占 Esc，不连带关掉底层面板（同 ChoiceModal）
function onKeydown(e: KeyboardEvent) {
  if (e.key !== 'Escape') return
  e.preventDefault()
  e.stopImmediatePropagation()
  close()
}
onMounted(() => {
  document.addEventListener('keydown', onKeydown, { capture: true })
  chooseRef.value?.focus()
})
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown, { capture: true }))

const { onMaskMouseDown, onMaskClick } = useMaskClose(close)
</script>

<style scoped>
.ig-tip {
  margin: 0 0 14px;
  padding: 10px 12px;
  border-radius: var(--radius-md);
  background: var(--accent-light);
  color: var(--text);
  font-size: var(--fs-sm);
  line-height: 1.6;
}
.ig-label {
  margin: 0 0 8px;
  font-size: var(--fs-sm);
  color: var(--text-secondary);
}
.ig-tabs {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.ig-tab {
  padding: 6px 12px;
  border: 1px solid var(--border);
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text);
  font: inherit;
  font-size: var(--fs-sm);
  cursor: pointer;
}
.ig-tab:hover { border-color: var(--accent); }
.ig-tab.active {
  border-color: var(--accent);
  background: var(--accent-light);
  color: var(--accent);
  font-weight: 600;
}
.ig-steps {
  margin: 16px 0 0;
  padding-left: 1.5em;
  list-style: decimal;
  font-size: var(--fs-base);
  line-height: 1.6;
  color: var(--text);
}
.ig-steps li + li { margin-top: 8px; }
.ig-steps li::marker {
  color: var(--accent);
  font-weight: 600;
}
.ig-ext {
  display: inline-block;
  margin-top: 14px;
  font-size: var(--fs-sm);
  color: var(--accent);
}
</style>
