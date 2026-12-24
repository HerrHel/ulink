<template>
  <aside
    v-if="prompt"
    class="ws-guide-banner"
    :class="{ 'is-touch': touch }"
    :data-kind="prompt.kind"
    data-testid="lv-retention-banner"
    role="status"
  >
    <span class="ws-guide-icon" aria-hidden="true" v-html="iconSvg"></span>
    <div class="ws-guide-copy">
      <strong class="ws-guide-title">{{ titleText }}</strong>
      <span class="ws-guide-desc">{{ descText }}</span>
    </div>
    <div class="ws-guide-actions">
      <template v-if="prompt.kind === 'guestShareSync' || prompt.kind === 'guestLocalSync'">
        <button
          type="button"
          class="btn btn-primary btn-xs"
          data-testid="lv-retention-login"
          @click="$emit('login')"
        >{{ t('retention.guestShareCta') }}</button>
      </template>
      <template v-else-if="prompt.kind === 'aiOrganizeImport'">
        <button
          type="button"
          class="btn btn-primary btn-xs"
          data-testid="lv-retention-ai"
          @click="$emit('ai-organize')"
        >{{ t('retention.aiOrganizeCta') }}</button>
      </template>
      <template v-else-if="prompt.kind === 'keepSaving'">
        <button
          v-if="!touch"
          type="button"
          class="ws-guide-link"
          data-testid="lv-retention-import"
          @click="$emit('import')"
        >{{ t('retention.coldStartImport') }}</button>
        <button
          v-else-if="guest"
          type="button"
          class="ws-guide-link"
          data-testid="lv-retention-login"
          @click="$emit('login')"
        >{{ t('retention.guestShareCta') }}</button>
        <button
          type="button"
          class="btn btn-primary btn-xs"
          data-testid="lv-retention-add"
          @click="$emit('add')"
        >{{ t('retention.keepSavingAdd') }}</button>
      </template>
      <!-- 手机上很少有人能拿到书签文件：先引导粘贴网址，导入降为文字入口 -->
      <template v-else-if="touch">
        <button
          type="button"
          class="ws-guide-link"
          data-testid="lv-retention-import"
          @click="$emit('import')"
        >{{ t('retention.coldStartImportFile') }}</button>
        <button
          type="button"
          class="btn btn-primary btn-xs"
          data-testid="lv-retention-add"
          @click="$emit('add')"
        >{{ t('retention.coldStartAdd') }}</button>
      </template>
      <template v-else>
        <a
          v-if="showEdge"
          class="ws-guide-link"
          data-testid="lv-retention-edge"
          :href="edgeUrl"
          target="_blank"
          rel="noopener noreferrer"
        >{{ t('retention.coldStartEdge') }}</a>
        <button
          type="button"
          class="btn btn-primary btn-xs"
          data-testid="lv-retention-import"
          @click="$emit('import')"
        >{{ t('retention.coldStartImport') }}</button>
      </template>
    </div>
    <button
      type="button"
      class="ws-guide-close"
      data-testid="lv-retention-dismiss"
      :title="t('retention.dismiss')"
      :aria-label="t('retention.dismiss')"
      @click="$emit('dismiss')"
    >
      <span aria-hidden="true" v-html="I.close"></span>
    </button>
  </aside>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { I } from '../../config/icons.js'
import { useI18n } from '../../i18n/index.js'
import { isDesktopEdge } from '../../lib/browserEnv.js'
import type { WorkspacePrompt } from '../../lib/retentionPrompts.js'

const props = defineProps<{
  prompt: WorkspacePrompt
  edgeUrl: string
  /** 触屏设备：装不了 Edge 扩展，主推粘贴网址 */
  touch?: boolean
  /** 未登录：AI 整理前会先要求登录，文案提前说明 */
  guest?: boolean
}>()

defineEmits<{
  login: []
  'ai-organize': []
  import: []
  add: []
  dismiss: []
}>()

const { t, tN } = useI18n()

/** 扩展只上架了 Edge 商店，其他浏览器装不了，不给入口 */
const showEdge = computed(() => !props.touch && isDesktopEdge())

const iconSvg = computed(() => {
  if (props.prompt.kind === 'guestShareSync' || props.prompt.kind === 'guestLocalSync') return I.cloud
  if (props.prompt.kind === 'aiOrganizeImport') return I.sparkles
  if (props.touch || props.prompt.kind === 'keepSaving') return I.link
  return I.import
})

const titleText = computed(() => {
  if (props.prompt.kind === 'guestShareSync') return t('retention.guestShareTitle')
  if (props.prompt.kind === 'guestLocalSync') return tN('retention.guestLocalTitle', props.prompt.localCount ?? 0)
  if (props.prompt.kind === 'aiOrganizeImport') {
    return tN('retention.aiOrganizeTitle', props.prompt.importCount ?? 0)
  }
  if (props.prompt.kind === 'keepSaving') return tN('retention.keepSavingTitle', props.prompt.localCount ?? 0)
  return t(props.touch ? 'retention.coldStartTitleTouch' : 'retention.coldStartTitle')
})

const descText = computed(() => {
  if (props.prompt.kind === 'guestShareSync') return t('retention.guestShareDesc')
  if (props.prompt.kind === 'guestLocalSync') return t('retention.guestLocalDesc')
  if (props.prompt.kind === 'aiOrganizeImport') return t(props.guest ? 'retention.aiOrganizeDescGuest' : 'retention.aiOrganizeDesc')
  if (props.prompt.kind === 'keepSaving') {
    if (!props.touch) return t('retention.keepSavingDesc')
    return t(props.guest ? 'retention.keepSavingDescGuest' : 'retention.keepSavingDescTouch')
  }
  return t(props.touch ? 'retention.coldStartDescTouch' : 'retention.coldStartDesc')
})
</script>

<style scoped>
.ws-guide-banner {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 0 10px;
  padding: 9px 12px;
  border-radius: var(--radius-lg);
  background: var(--bg-card);
  border: 1px solid var(--border-light);
  box-shadow: var(--shadow-card);
}
.ws-guide-icon {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  border-radius: var(--radius-md);
  background: var(--accent-light);
  color: var(--accent);
  flex-shrink: 0;
}
.ws-guide-icon :deep(svg) {
  width: 15px;
  height: 15px;
  display: block;
}
.ws-guide-copy {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 8px;
  min-width: 0;
  flex: 1;
}
.ws-guide-title {
  font-size: var(--fs-sm);
  font-weight: 600;
  color: var(--text);
}
.ws-guide-desc {
  font-size: var(--fs-xs);
  color: var(--text-secondary);
}
.ws-guide-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.ws-guide-link {
  border: none;
  background: none;
  font-family: inherit;
  cursor: pointer;
  padding: 4px 6px;
  font-size: var(--fs-xs);
  color: var(--text-secondary);
  text-decoration: underline;
  text-underline-offset: 3px;
  white-space: nowrap;
}
.ws-guide-link:hover {
  color: var(--accent);
}
.ws-guide-close {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: none;
  background: transparent;
  border-radius: var(--radius-sm);
  color: var(--text-muted);
  cursor: pointer;
  transition: color 0.15s ease, background-color 0.15s ease;
}
.ws-guide-close:hover {
  color: var(--text);
  background: var(--surface-hover);
}
.ws-guide-close :deep(svg) {
  width: 14px;
  height: 14px;
  display: block;
}
/* 窄屏固定两行：标题 + 关闭 / 说明 + 按钮 */
@media (max-width: 640px) {
  .ws-guide-banner {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto auto;
    grid-template-areas:
      'icon title title close'
      'desc desc actions actions';
    gap: 6px 10px;
  }
  .ws-guide-icon { grid-area: icon; }
  .ws-guide-copy { display: contents; }
  .ws-guide-title { grid-area: title; }
  .ws-guide-desc { grid-area: desc; }
  .ws-guide-actions { grid-area: actions; justify-content: flex-end; }
  .ws-guide-close { grid-area: close; }
  /* 冷启动说明在窄窗口省掉；手机上保留，说明网址从哪来 */
  .ws-guide-banner[data-kind='coldStartImport']:not(.is-touch) .ws-guide-desc { display: none; }
}
</style>
