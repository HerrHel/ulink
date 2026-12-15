<template>
  <div v-if="vault.isVaultUnlocked && auth.user" class="sp-card">
    <div class="sp-card-head">{{ t('settings.vaultSync.title') }}</div>
    <div class="sp-card-row">
      <div class="sp-row-meta">
        <span class="sp-row-title">{{ t(enabled ? 'settings.vaultSync.on' : 'settings.vaultSync.off') }}</span>
        <span class="sp-row-desc">{{ t('settings.vaultSync.details') }}</span>
        <span v-if="vaultStatus" class="sp-row-desc" role="status">
          {{ t('settings.vaultSync.' + vaultStatus, { n: vaultConflict?.count ?? 0 }) }}
        </span>
      </div>
    </div>
    <div v-if="!enabled" class="sp-card-row">
      <input v-model="recovery" type="password" autocomplete="off" :aria-label="t('settings.vaultSync.key')" :placeholder="t('settings.vaultSync.key')">
      <button class="btn btn-primary btn-sm" :disabled="vaultBusy || !recovery.trim()" @click="enable">
        {{ t('settings.vaultSync.enable') }}
      </button>
    </div>
    <div v-else class="sp-card-row">
      <button class="btn btn-primary btn-sm" :disabled="vaultBusy" @click="runVaultSync('sync')">{{ t('settings.vaultSync.now') }}</button>
      <button class="btn btn-secondary btn-sm" :disabled="vaultBusy" @click="runVaultSync('pause')">{{ t('settings.vaultSync.stop') }}</button>
    </div>
    <div v-if="enabled && vaultConflict" class="sp-card-row">
      <button v-for="side in sides" :key="side" class="btn btn-secondary btn-sm" :disabled="vaultBusy" @click="resolve(side)">
        {{ t('settings.vaultSync.' + side) }}
      </button>
    </div>
    <div v-if="known" class="sp-card-row">
      <button class="btn btn-secondary btn-sm" :disabled="vaultBusy" @click="clearCloud">{{ t('settings.vaultSync.remove') }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { t } from '../../../i18n/index.js'
import { useVaultStore } from '../../../stores/vault.js'
import { useAuthStore } from '../../../stores/auth.js'
import { runVaultSync, vaultConfig, vaultBusy, vaultStatus, vaultConflict } from '../../../composables/domain/vaultSync.js'

const vault = useVaultStore()
const auth = useAuthStore()
const recovery = ref('')
const sides = ['local', 'cloud'] as const
const known = computed(() => vaultConfig.value?.uid === auth.user?.id && vaultConfig.value?.kid === vault.vaultKid)
const enabled = computed(() => known.value && vaultConfig.value?.enabled)
function enable() {
  void runVaultSync('enable', recovery.value)
  recovery.value = ''
}
function resolve(side: typeof sides[number]) {
  if (window.confirm(t('settings.vaultSync.overwrite'))) void runVaultSync(side)
}
function clearCloud() {
  if (window.confirm(t('settings.vaultSync.confirm'))) void runVaultSync('clear')
}
</script>
