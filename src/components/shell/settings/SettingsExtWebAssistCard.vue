<template>
  <!-- 扩展 2.1.1「划词保存与已收藏提示」：只在侧边栏模式、且扩展支持该功能时出现 -->
  <div v-if="visible" class="sp-card" data-testid="lv-ext-assist-card">
    <div class="sp-card-row">
      <div class="sp-row-meta">
        <div class="sp-row-title-with-badge">
          <span class="sp-row-title">{{ t('extPanel.assistTitle') }}</span>
          <span class="sp-sync-status" data-testid="lv-ext-assist-status" :class="store.caps.webAssistOn ? 'ok' : 'error'">
            {{ store.caps.webAssistOn ? t('extPanel.assistOn') : t('extPanel.assistOff') }}
          </span>
        </div>
        <span class="sp-row-desc">{{ t('extPanel.assistDesc') }}</span>
        <span v-if="!store.caps.webAssistOn" class="sp-row-desc">{{ t('extPanel.assistPermissionHint') }}</span>
        <span v-if="store.assistPending" class="sp-row-desc ext-assist-waiting" data-testid="lv-ext-assist-waiting">{{ t('extPanel.assistWaiting') }}</span>
      </div>
      <div class="sp-row-ctrl">
        <button
          v-if="store.caps.webAssistOn"
          class="btn btn-secondary btn-sm"
          data-testid="lv-ext-assist-disable"
          @click.stop="setWebAssist(false)"
        >
          {{ t('extPanel.assistDisable') }}
        </button>
        <button
          v-else
          class="btn btn-primary btn-sm"
          data-testid="lv-ext-assist-enable"
          :disabled="store.assistPending"
          @click.stop="setWebAssist(true)"
        >
          {{ t('extPanel.assistEnable') }}
        </button>
      </div>
    </div>
    <div v-if="store.caps.webAssistOn && store.caps.webAssistHidden > 0" class="sp-card-row">
      <div class="sp-row-meta">
        <span class="sp-row-desc">{{ tN('extPanel.assistHidden', store.caps.webAssistHidden) }}</span>
      </div>
      <div class="sp-row-ctrl">
        <button class="btn btn-ghost btn-sm" data-testid="lv-ext-assist-unhide" @click.stop="unhideWebAssist()">
          {{ t('extPanel.assistUnhide') }}
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import { useExtPanelStore } from '../../../stores/extPanel.js'
// 静态引入：「开启」要在点击处理里同步发消息，外壳借这次点击申请浏览器权限，不能等按需加载
import { setWebAssist, unhideWebAssist } from '../../../composables/useExtBrowserTools.js'
import { useI18n } from '../../../i18n/index.js'

const { t, tN } = useI18n()
const store = useExtPanelStore()
const visible = computed(() => store.active && store.caps.webAssist)
</script>

<style scoped>
.ext-assist-waiting { color: var(--primary); }
</style>
