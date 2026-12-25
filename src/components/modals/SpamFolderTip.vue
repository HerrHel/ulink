<template>
  <div v-if="show" class="spam-tip" role="note">
    <span class="spam-tip-icon" aria-hidden="true" v-html="I.alert"></span>
    <div>
      <p class="spam-tip-title">{{ t('modal.auth.spamTipTitle') }}</p>
      <p class="spam-tip-text">{{ t('modal.auth.spamTipText') }}</p>
    </div>
  </div>
</template>

<script setup lang="ts">
/** 验证码已发出后的「查垃圾邮件」提醒，仅微软系邮箱显示；登录与设置密码两处共用 */
import { computed } from 'vue'
import { I } from '../../config/icons.js'
import { t } from '../../i18n/index.js'
import { isMicrosoftMail } from '../../lib/microsoftMail.js'

const props = defineProps<{ email: string }>()
const show = computed(() => isMicrosoftMail(props.email))
</script>

<style scoped>
.spam-tip{
  display:flex;align-items:flex-start;gap:8px;
  margin:0 0 16px;padding:10px 12px;
  border-radius:var(--radius-sm);
  background:var(--amber-light);
  text-align:left;line-height:1.5;
}
.spam-tip-icon{display:inline-flex;flex-shrink:0;margin-top:2px;color:var(--amber)}
.spam-tip-icon :deep(svg){width:16px;height:16px}
.spam-tip-title{margin:0;font-size:var(--fs-sm);font-weight:600;color:var(--text)}
.spam-tip-text{margin:2px 0 0;font-size:var(--fs-xs);color:var(--text-secondary)}
</style>
