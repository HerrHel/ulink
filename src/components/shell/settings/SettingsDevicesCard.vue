<template>
  <div class="sp-card" data-testid="lv-devices">
    <div class="sp-card-head">{{ t('settings.devices') }}</div>

    <div v-if="!devices" class="sp-card-row">
      <span class="sp-row-desc" role="status">{{ failed ? t('settings.devicesFailed') : t('settings.devicesLoading') }}</span>
      <button v-if="failed" type="button" class="sp-quiet-link" data-testid="lv-devices-retry" @click="load">{{ t('settings.devicesRetry') }}</button>
    </div>

    <template v-else>
      <div v-for="d in shown" :key="d.id" class="sp-card-row dev-row" data-testid="lv-device-row">
        <div class="sp-row-meta">
          <span class="sp-row-title">
            {{ describeUserAgent(d.userAgent) || t('settings.deviceUnknown') }}
            <span v-if="d.id === me" class="dev-current">{{ t('settings.deviceCurrent') }}</span>
          </span>
          <span class="sp-row-desc">{{ timesOf(d) }}</span>
        </div>
        <div v-if="d.id !== me && !(asking?.length === 1 && asking[0] === d.id)" class="sp-row-ctrl">
          <button type="button" class="btn btn-ghost btn-sm" data-testid="lv-device-signout" :disabled="busy" @click="ask([d.id])">{{ t('settings.deviceSignOut') }}</button>
        </div>
        <DeviceSignOutForm v-if="asking?.length === 1 && asking[0] === d.id" v-model="wipe" :busy="busy" @confirm="onConfirm" @cancel="asking = null" />
      </div>

      <div v-if="sorted.length > shown.length" class="sp-card-row">
        <button type="button" class="sp-quiet-link" data-testid="lv-devices-all" @click="showAll = true">{{ t('settings.deviceShowAll', { n: sorted.length }) }}</button>
      </div>

      <div class="sp-card-row dev-row">
        <div class="sp-row-meta"><span class="sp-row-desc">{{ t('settings.devicesDesc') }}</span></div>
        <div v-if="others.length > 1 && !askingAll" class="sp-row-ctrl">
          <button type="button" class="btn btn-ghost btn-sm text-danger" data-testid="lv-devices-signout-others" :disabled="busy" @click="ask(others.map(d => d.id))">{{ t('settings.deviceSignOutOthers') }}</button>
        </div>
        <DeviceSignOutForm v-if="askingAll" v-model="wipe" many :busy="busy" @confirm="onConfirm" @cancel="asking = null" />
      </div>
    </template>
  </div>
</template>

<script setup lang="ts">
/** 设置 → 账号：登录过本账号的设备。接口与限制见 lib/deviceSessions.ts。 */
import { computed, onMounted, ref } from 'vue'
import { getLocale, t } from '../../../i18n/index.js'
import { toast } from '../../../lib/toast.js'
import { describeUserAgent, getThisDeviceId, listDevices, signOutDevices, type DeviceSession } from '../../../lib/deviceSessions.js'
import DeviceSignOutForm from './DeviceSignOutForm.vue'

const COLLAPSED = 5

const devices = ref<DeviceSession[] | null>(null)
const me = ref('')
const failed = ref(false)
const busy = ref(false)
const showAll = ref(false)
/** 正在确认要退出的设备 */
const asking = ref<string[] | null>(null)
const askingAll = computed(() => (asking.value?.length ?? 0) > 1)
const wipe = ref(true)

/** 当前设备排最前，其余按最近更新（平台没说明 updated_at 的含义，不能当成「上次使用」） */
const sorted = computed(() => [...devices.value ?? []].sort((a, b) =>
  Number(b.id === me.value) - Number(a.id === me.value) || b.updatedAt - a.updatedAt))
const shown = computed(() => showAll.value ? sorted.value : sorted.value.slice(0, COLLAPSED))
const others = computed(() => sorted.value.filter((d) => d.id !== me.value))

const fmt = (ms: number) => new Date(ms).toLocaleString(getLocale(), { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false })
function timesOf(d: DeviceSession): string {
  const parts: string[] = []
  if (d.createdAt) parts.push(t('settings.deviceSignedInAt', { date: fmt(d.createdAt) }))
  if (d.updatedAt - d.createdAt > 60_000) parts.push(t('settings.deviceSeenAt', { date: fmt(d.updatedAt) }))
  return parts.join(' · ')
}

async function load() {
  failed.value = false
  try {
    const [id, list] = await Promise.all([getThisDeviceId(), listDevices()])
    me.value = id
    devices.value = list
  } catch {
    failed.value = true
  }
}

function ask(ids: string[]) {
  wipe.value = true
  asking.value = ids
}

async function onConfirm() {
  const ids = asking.value
  if (busy.value || !ids) return
  busy.value = true
  try {
    const r = await signOutDevices(ids, wipe.value)
    if (r.devices) devices.value = r.devices
    if (r.ok) {
      toast(t(wipe.value ? 'settings.deviceSignedOutWipe' : 'settings.deviceSignedOut'))
      asking.value = null
      return
    }
    toast(t(r.reason === 'wipe' ? 'settings.deviceWipeUnavailable'
      : r.reason === 'partial' ? 'settings.devicePartial' : 'settings.deviceUnverified'), false)
    if (r.reason !== 'wipe') asking.value = null
  } finally {
    busy.value = false
  }
}

onMounted(load)
</script>

<style scoped>
.dev-row { flex-wrap: wrap; }
.dev-current { margin-left: 6px; font-size: var(--fs-2xs); font-weight: 500; color: var(--text-muted); }
</style>
