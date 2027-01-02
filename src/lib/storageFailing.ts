/**
 * storageFailing.ts — 最近一次写本机存储没成功：内存里有还没落盘的内容。下次写成功自动复位（stores/app.ts 写入）
 */
import { ref } from 'vue'

export const storageFailing = ref(false)
