<template>
  <div class="toasts" id="toasts" role="status" aria-live="polite">
    <div v-for="toast in store.toasts" :key="toast.id"
         :class="['toast', toast.ok ? 'ok' : 'err']"
         :style="{ opacity: toast.opacity, transform: toast.transform, transition: toast.transition || '' }">
      <span aria-hidden="true" v-html="toast.ok ? I.check : I.alert" class="toast-icon"></span>
      <span v-text="toast.msg"></span>
    </div>
  </div>

  <div v-if="store.undoToast" class="undo-toast" :class="store.undoToast.cls" role="status" aria-live="polite">
    <span class="undo-toast-msg">{{ store.undoToast.msg }}</span>
    <button v-if="store.undoToast.extra" class="undo-toast-btn undo-toast-extra" data-testid="lv-toast-extra" @click="runAndClose(store.undoToast.extra.run)">{{ store.undoToast.extra.label }}</button>
    <button class="undo-toast-btn undo-toast-undo" @click="runAndClose(store.undoToast.undoFn)">{{ store.undoToast.actionLabel || t('toast.undo') }}</button>
    <button v-if="!store.undoToast.extra" class="undo-toast-btn undo-toast-confirm" @click="store.dismissUndo()">{{ t('common.confirm') }}</button>
    <span class="undo-toast-countdown">{{ store.undoToast.countdown }}s</span>
  </div>
</template>

<script setup lang="ts">
import { useToastStore } from '../../stores/toast.js'
import { I } from '../../config/icons.js'
import { t } from '../../i18n/index.js'

const store = useToastStore()

function runAndClose(run: () => void) {
  // 先收起再执行：动作本身可能弹出新的提示（如「仍然保存」后的「撤销」），不能被一起收掉
  store.dismissUndo()
  run()
}
</script>
