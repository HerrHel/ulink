<template>
  <div v-if="password.length > 0 && password.length < 8" class="pw-hint">{{ t('e2e.pwRemaining', { n: 8 - password.length }) }}</div>
  <div v-else-if="reason" class="pw-hint" data-testid="lv-master-pw-weak">{{ TEXT[reason]() }}</div>
</template>

<script setup lang="ts">
/** 新主密码为什么还不能用。紧跟在输入框下面：放到弹窗底部会被手机键盘挡住，只剩一个灰按钮 */
import { computed } from 'vue'
import { t } from '../../i18n/index.js'
import { weakReason, type WeakReason } from '../../lib/passwordStrength.js'

const props = defineProps<{ password: string }>()
const reason = computed(() => weakReason(props.password))
const TEXT: Record<WeakReason, () => string> = {
  digits: () => t('e2e.pwWeakDigits'),
  common: () => t('e2e.pwWeakCommon'),
  sequence: () => t('e2e.pwWeakSequence'),
  short: () => t('e2e.pwWeakShort'),
}
</script>
