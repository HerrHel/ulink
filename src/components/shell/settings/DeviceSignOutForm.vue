<template>
  <div class="dev-form" data-testid="lv-device-form">
    <label class="dev-wipe">
      <input v-model="wipe" type="checkbox" data-testid="lv-device-wipe" :disabled="busy">
      <span>{{ t(many ? 'settings.deviceWipeOptionMany' : 'settings.deviceWipeOption') }}</span>
    </label>
    <p class="sp-row-desc dev-hint">{{ t(wipe ? 'settings.deviceWipeHint' : 'settings.deviceKeepHint') }}</p>
    <div class="dev-actions">
      <button type="button" class="btn btn-secondary btn-sm" :disabled="busy" @click="emit('cancel')">{{ t('common.cancel') }}</button>
      <button type="button" class="btn btn-danger btn-sm" data-testid="lv-device-confirm" :disabled="busy" @click="emit('confirm')">
        {{ busy ? t('settings.deviceSigningOut') : t(many ? 'settings.deviceSignOutOthers' : 'settings.deviceSignOut') }}
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
/** 退出设备前的确认：要不要同时清除对方本机的书签（SettingsDevicesCard 用） */
import { t } from '../../../i18n/index.js'

const wipe = defineModel<boolean>({ required: true })
defineProps<{ busy: boolean; many?: boolean }>()
const emit = defineEmits<{ confirm: []; cancel: [] }>()
</script>

<style scoped>
.dev-form { flex: 1 0 100%; display: flex; flex-direction: column; gap: 6px; }
.dev-wipe { display: flex; align-items: center; gap: 8px; font-size: var(--fs-sm); color: var(--text); cursor: pointer; }
.dev-wipe input { width: 16px; height: 16px; margin: 0; flex-shrink: 0; accent-color: var(--accent); }
.dev-hint { margin: 0; }
.dev-actions { display: flex; justify-content: flex-end; gap: 8px; margin-top: 4px; }
</style>
