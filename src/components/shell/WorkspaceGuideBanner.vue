<template>
  <aside
    v-if="prompt"
    class="ws-guide-banner"
    :class="{ 'is-touch': touch, 'has-form': canSave }"
    :data-kind="prompt.kind"
    data-testid="lv-retention-banner"
  >
    <span class="ws-guide-icon" aria-hidden="true" v-html="iconSvg"></span>
    <div class="ws-guide-copy" role="status">
      <strong class="ws-guide-title">{{ titleText }}</strong>
      <!-- 说明里的 {key} 位置放按键样式 -->
      <span class="ws-guide-desc">{{ descParts[0] }}<template v-if="descParts.length > 1"><kbd v-for="k in descKeys" :key="k">{{ k }}</kbd>{{ descParts[1] }}</template></span>
    </div>
    <div class="ws-guide-actions">
      <!-- 没写进本机时只说这件事，写成后自动回到原来的引导 -->
      <button v-if="unwritten" type="button" class="btn btn-primary btn-xs" data-testid="lv-retention-retry" @click="retrySave()">{{ t('common.retry') }}</button>
      <template v-else-if="prompt.kind === 'guestShareSync' || prompt.kind === 'guestLocalSync'">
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
      <template v-else-if="prompt.kind === 'webSave'">
        <template v-if="!prompt.done && onEdge">
          <a
            :class="webSaveTried ? 'ws-guide-link' : 'btn btn-primary btn-xs'"
            data-testid="lv-web-save-edge"
            :href="edgeUrl"
            target="_blank"
            rel="noopener noreferrer"
            @click="webSaveTried = true"
          >{{ t(webSaveTried ? 'retention.webSaveEdgeAgain' : 'retention.webSaveEdgeCta') }}</a>
        </template>
        <!-- 只供拖到书签栏；在本页点它没有意义，改为提示怎么拖 -->
        <a
          v-else-if="!prompt.done"
          class="ws-guide-drag"
          data-testid="lv-web-save-drag"
          draggable="true"
          :href="bookmarklet"
          @click.prevent="webSaveTried = true"
        >{{ t('retention.webSaveButton') }}</a>
      </template>
      <!-- 冷启动 / 继续存：存网址直接在下方输入框完成，这里只留次要入口 -->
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
          v-if="prompt.kind === 'keepSaving' && touch && guest"
          type="button"
          class="ws-guide-link"
          data-testid="lv-retention-login"
          @click="$emit('login')"
        >{{ t('retention.guestShareCta') }}</button>
        <button
          v-else-if="prompt.kind === 'coldStartImport' || !touch"
          type="button"
          class="ws-guide-link"
          data-testid="lv-retention-import"
          @click="$emit('import')"
        >{{ t(touch || prompt.kind === 'keepSaving' ? 'retention.coldStartImportFile' : 'retention.coldStartImport') }}</button>
      </template>
    </div>
    <button
      v-if="!unwritten"
      type="button"
      class="ws-guide-close"
      data-testid="lv-retention-dismiss"
      :title="t('retention.dismiss')"
      :aria-label="t('retention.dismiss')"
      @click="$emit('dismiss')"
    >
      <span aria-hidden="true" v-html="I.close"></span>
    </button>
    <form v-if="canSave" class="ws-guide-form" novalidate @submit.prevent="submit()">
      <input
        ref="inputEl"
        v-model="url"
        class="form-input"
        type="text"
        inputmode="url"
        enterkeyhint="done"
        autocomplete="off"
        autocapitalize="off"
        spellcheck="false"
        data-testid="lv-retention-url"
        :placeholder="t(touch ? 'retention.urlPlaceholderTouch' : 'retention.urlPlaceholder')"
        :aria-label="t('retention.urlLabel')"
        :aria-invalid="!!error"
        aria-describedby="wsGuideError"
        @input="error = ''; existingId = ''"
      >
      <button type="submit" class="btn btn-primary btn-sm" data-testid="lv-retention-add" :aria-busy="saving">{{ t(saving ? 'retention.savingUrl' : 'retention.saveUrl') }}</button>
      <p id="wsGuideError" class="ws-guide-error" aria-live="polite">{{ error }}</p>
      <button v-if="existingId" type="button" class="ws-guide-link" data-testid="lv-retention-view" @click="openSaved(existingId)">{{ t('msg.viewSaved') }}</button>
      <button v-if="existingId" type="button" class="ws-guide-link" data-testid="lv-retention-force" :disabled="saving" @click="submit(true)">{{ t('msg.saveAnyway') }}</button>
    </form>
  </aside>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { I } from '../../config/icons.js'
import { useI18n } from '../../i18n/index.js'
import { isDesktopEdge } from '../../lib/browserEnv.js'
import { webSaveBookmarklet } from '../../lib/webSaveBookmarklet.js'
import { lastImportCount } from '../../lib/retentionPrompts.js'
import { quickSaveUrl } from '../../composables/domain/quickSave.js'
import { openSaved, retrySave } from '../../composables/domain/useBookmark.js'
import { storageFailing } from '../../lib/storageFailing.js'
import { useDataStore } from '../../stores/data.js'
import type { WorkspacePrompt } from '../../lib/retentionPrompts.js'

const props = defineProps<{
  prompt: WorkspacePrompt
  edgeUrl: string
  /** 触屏设备：装不了 Edge 扩展，也很少有人能拿到书签文件 */
  touch?: boolean
  /** 未登录：AI 整理前会先要求登录，文案提前说明 */
  guest?: boolean
}>()

defineEmits<{
  login: []
  'ai-organize': []
  import: []
  dismiss: []
}>()

const { t, tN } = useI18n()

/** 扩展只上架了 Edge 商店，其他浏览器装不了，不给入口 */
const onEdge = isDesktopEdge()
const showEdge = computed(() => props.prompt.kind === 'coldStartImport' && !props.touch && onEdge)

const bookmarklet = webSaveBookmarklet()
/** 点过安装 / 点过（而不是拖动）书签栏按钮：换成下一步说明 */
const webSaveTried = ref(false)
const isMac = /Macintosh/.test(navigator.userAgent)

/** 有内容没写进本机。还没存过自己的书签时不提：输入框得留着让他存第一个 */
const unwritten = computed(() => storageFailing.value && props.prompt.kind !== 'coldStartImport')

const canSave = computed(() => !unwritten.value && (props.prompt.kind === 'coldStartImport' || props.prompt.kind === 'keepSaving'))
const inputEl = ref<HTMLInputElement | null>(null)
const url = ref('')
const error = ref('')
/** 刚才因为已有同一页没存：记下那一条，给「查看」和「仍然保存」 */
const existingId = ref('')
const saving = ref(false)
const lastSavedId = ref('')
/** 刚在这里存下的书签名：从 store 取，后台读到网页标题后跟着更新，撤销后自动不再显示 */
const lastSavedTitle = computed(() => {
  const bm = lastSavedId.value ? useDataStore().bookmarkMap[lastSavedId.value] : undefined
  return bm && !bm.deletedAt ? bm.title : ''
})


async function submit(force = false) {
  if (saving.value) return
  const text = url.value.trim()
  if (!text) {
    error.value = t('retention.urlEmpty')
    inputEl.value?.focus()
    return
  }
  saving.value = true
  error.value = ''
  existingId.value = ''
  try {
    const res = await quickSaveUrl(text, force)
    if (res.status === 'saved' || res.status === 'unsaved') {
      lastSavedId.value = res.id
      if (url.value.trim() === text) url.value = ''
      // 收起手机键盘，好看到刚存下的书签；电脑上留在输入框里接着存
      if (props.touch) inputEl.value?.blur()
    } else if (url.value.trim() !== text) {
      // 等待期间已换成别的网址：上一个的结果不显示在新网址下面
    } else if (res.status === 'duplicate') {
      error.value = t('retention.urlDuplicate', { title: res.title, where: res.where })
      existingId.value = res.id
    }
    else if (res.status === 'invalid') error.value = t('retention.urlInvalid')
  } catch {
    error.value = t('retention.urlFailed')
  } finally {
    saving.value = false
  }
}

const iconSvg = computed(() => {
  if (props.prompt.kind === 'guestShareSync' || props.prompt.kind === 'guestLocalSync') return I.cloud
  if (props.prompt.kind === 'aiOrganizeImport') return I.sparkles
  if (unwritten.value) return I.alert
  return props.prompt.kind === 'keepSaving' || props.prompt.kind === 'webSave' ? I.check : I.link
})

const titleText = computed(() => {
  if (unwritten.value) return t('retention.notWritten')
  if (props.prompt.kind === 'guestShareSync') return t('retention.guestShareTitle')
  if (props.prompt.kind === 'guestLocalSync') return tN('retention.guestLocalTitle', props.prompt.localCount ?? 0)
  if (props.prompt.kind === 'aiOrganizeImport') {
    return tN('retention.aiOrganizeTitle', props.prompt.uncatCount ?? 0)
  }
  if (props.prompt.kind === 'webSave') {
    if (props.prompt.done) return t('retention.webSaveDoneTitle')
    if (onEdge && webSaveTried.value) return t('retention.webSaveEdgeNextTitle')
    if (lastSavedTitle.value) return t('retention.keepSavingJustSaved', { title: lastSavedTitle.value })
    return lastImportCount.value > 0 ? tN('retention.webSaveImported', lastImportCount.value) : t('retention.webSaveTitle')
  }
  if (props.prompt.kind === 'keepSaving') {
    return lastSavedTitle.value
      ? t('retention.keepSavingJustSaved', { title: lastSavedTitle.value })
      : tN('retention.keepSavingTitle', props.prompt.localCount ?? 0)
  }
  return t('retention.coldStartTitle')
})

const descText = computed(() => {
  if (unwritten.value) return t('retention.notWrittenDesc')
  if (props.prompt.kind === 'guestShareSync') return t('retention.guestShareDesc')
  if (props.prompt.kind === 'guestLocalSync') return t('retention.guestLocalDesc')
  if (props.prompt.kind === 'aiOrganizeImport') return t(props.guest ? 'retention.aiOrganizeDescGuest' : 'retention.aiOrganizeDesc')
  if (props.prompt.kind === 'webSave') {
    if (props.prompt.done) return t('retention.webSaveDoneDesc')
    if (onEdge) return t(webSaveTried.value ? 'retention.webSaveEdgeNextDesc' : 'retention.webSaveEdgeDesc')
    return t(webSaveTried.value ? 'retention.webSaveDragHint' : 'retention.webSaveDragDesc')
  }
  if (props.prompt.kind === 'keepSaving') {
    return t(props.touch && props.guest ? 'retention.keepSavingDescGuest' : 'retention.keepSavingDesc')
  }
  return t(props.touch ? 'retention.coldStartDescTouch' : 'retention.coldStartDesc')
})

const descParts = computed(() => descText.value.split('{key}'))
const descKeys = computed(() => {
  const last = onEdge ? 'S' : 'B'
  return isMac ? ['⌘', '⇧', last] : ['Ctrl', 'Shift', last]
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
/* 书签名可能很长，电脑引导固定为上下两行 */
.ws-guide-banner[data-kind='webSave'] .ws-guide-copy { flex-direction: column; flex-wrap: nowrap; align-items: stretch; gap: 2px; }
.ws-guide-banner[data-kind='webSave'] .ws-guide-title { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.ws-guide-desc kbd {
  margin: 0 1px;
  padding: 1px 5px;
  border: 1px solid var(--border-hover);
  border-radius: var(--radius-xs);
  background: var(--surface);
  color: var(--text);
  font-family: var(--font-mono);
  font-size: 11px;
}
.ws-guide-drag {
  padding: 5px 12px;
  border: 1px dashed var(--accent);
  border-radius: var(--radius-base);
  background: var(--accent-light);
  color: var(--accent);
  font-size: var(--fs-xs);
  font-weight: 600;
  text-decoration: none;
  white-space: nowrap;
  cursor: grab;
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
/* 带输入框：标题 + 关闭 / 输入框 + 存下 / 说明 + 次要入口 */
.ws-guide-banner.has-form {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr) auto auto;
  grid-template-areas:
    'icon title title close'
    'form form form form'
    'desc desc actions actions';
  gap: 8px 10px;
}
.has-form .ws-guide-icon { grid-area: icon; }
.has-form .ws-guide-copy { display: contents; }
.has-form .ws-guide-title { grid-area: title; align-self: center; overflow-wrap: anywhere; }
.has-form .ws-guide-desc { grid-area: desc; align-self: center; }
.has-form .ws-guide-actions { grid-area: actions; justify-content: flex-end; }
.has-form .ws-guide-close { grid-area: close; }
/* 宽屏：次要入口紧跟在说明后面，不甩到最右边 */
@media (min-width: 641px) {
  .ws-guide-banner.has-form { grid-template-columns: auto auto minmax(0, 1fr) auto; column-gap: 8px; }
  .has-form .ws-guide-actions { justify-content: flex-start; }
}
.ws-guide-form {
  grid-area: form;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 0 8px;
}
.ws-guide-form .form-input { flex: 1; width: auto; min-width: 0; }
.ws-guide-form .btn { flex-shrink: 0; align-self: stretch; }
.ws-guide-error {
  flex-basis: 100%;
  margin: 0;
  font-size: var(--fs-xs);
  color: var(--danger);
}
.ws-guide-error:not(:empty) { margin-top: 6px; }
/* 防止 iOS 点进输入框时整页放大 */
.is-touch .ws-guide-form .form-input { font-size: 16px; }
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
}
</style>
