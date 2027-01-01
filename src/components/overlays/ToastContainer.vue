<template>
  <div class="toasts" id="toasts" role="status" aria-live="polite">
    <div v-for="toast in store.toasts" :key="toast.id"
         :class="['toast', toast.ok ? 'ok' : 'err']"
         :style="{ opacity: toast.opacity, transform: toast.transform, transition: toast.transition || '' }">
      <span aria-hidden="true" v-html="toast.ok ? I.check : I.alert" class="toast-icon"></span>
      <span v-text="toast.msg"></span>
    </div>
  </div>

  <div v-if="store.undoToast" class="undo-toast" :class="[store.undoToast.cls, { 'has-extra': store.undoToast.extra }]" role="status" aria-live="polite">
    <span class="undo-toast-msg"><span class="undo-toast-text">{{ store.undoToast.msg }}</span><small v-if="store.undoToast.extra?.detail" class="undo-toast-detail">{{ store.undoToast.extra.detail }}</small></span>
    <button v-if="store.undoToast.extra" class="undo-toast-btn undo-toast-extra" data-testid="lv-toast-extra" @click="runAndClose(store.undoToast.extra.run)">{{ store.undoToast.extra.label }}</button>
    <button class="undo-toast-btn undo-toast-undo" @click="runAndClose(store.undoToast.undoFn)">{{ store.undoToast.actionLabel || t('toast.undo') }}</button>
    <button v-if="!store.undoToast.extra" class="undo-toast-btn undo-toast-confirm" @click="store.dismissUndo()">{{ t('common.confirm') }}</button>
    <span class="undo-toast-countdown">{{ store.undoToast.countdown }}s</span>
  </div>
</template>

<script setup lang="ts">
import { watch } from 'vue'
import { useToastStore } from '../../stores/toast.js'
import { useUIStore } from '../../stores/ui.js'
import { I } from '../../config/icons.js'
import { t } from '../../i18n/index.js'

const store = useToastStore()
const ui = useUIStore()
// 提示里的操作只对当时那份数据有效：进出私密空间后一律收起。sync：切换后新弹的提示不受影响
watch(() => ui.curSpace, () => store.dismissUndo(), { flush: 'sync' })

function runAndClose(run: () => void) {
  // 先收起再执行：动作本身可能弹出新的提示（如「仍然保存」后的「撤销」），不能被一起收掉
  store.dismissUndo()
  run()
}
</script>
