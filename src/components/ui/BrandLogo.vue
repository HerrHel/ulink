<template>
  <svg
    :width="svgSize"
    :height="svgSize"
    viewBox="0 0 240 240"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
    class="brand-logo-icon"
  >
    <!-- 轮廓化填充路径，与 public/logo.svg 逐字一致。不要改回「描边 + mask」：
         mask 默认范围不计线宽，会把横杆外缘和圆头裁掉（守卫见 infra/logo-consistency.test.ts） -->
    <path class="brand-logo-blue" d="M 24 83 A 13 13 0 0 0 11 96 A 13 13 0 0 0 24 109 L 120 109 C 147.38 109 163.49 111.81 170.02 115.97 C 173.28 118.04 174.89 120 176.44 124.16 C 176.54 124.43 176.64 124.71 176.74 125 L 203.51 125 C 202.87 121.56 201.99 118.26 200.81 115.09 C 197.61 106.5 191.72 98.96 183.98 94.03 C 168.51 84.19 148.62 83 120 83 L 24 83 z M 176.74 163 C 176.64 163.29 176.54 163.57 176.44 163.84 C 174.89 168 173.28 169.96 170.02 172.03 C 163.49 176.19 147.38 179 120 179 L 48 179 A 13 13 0 0 0 35 192 A 13 13 0 0 0 48 205 L 120 205 C 148.62 205 168.51 203.81 183.98 193.97 C 191.72 189.04 197.61 181.5 200.81 172.91 C 201.99 169.74 202.87 166.44 203.51 163 L 176.74 163 z" />
    <path class="brand-logo-green" d="M 120 35 C 91.38 35 71.49 36.19 56.02 46.03 C 48.28 50.96 42.39 58.5 39.19 67.09 C 38.01 70.26 37.13 73.56 36.49 77 L 63.26 77 C 63.36 76.71 63.46 76.43 63.56 76.16 C 65.11 72 66.72 70.04 69.98 67.97 C 76.51 63.81 92.62 61 120 61 L 192 61 A 13 13 0 0 0 205 48 A 13 13 0 0 0 192 35 L 120 35 z M 36.49 115 C 37.13 118.44 38.01 121.74 39.19 124.91 C 42.39 133.5 48.28 141.04 56.02 145.97 C 71.49 155.81 91.38 157 120 157 L 216 157 A 13 13 0 0 0 229 144 A 13 13 0 0 0 216 131 L 120 131 C 92.62 131 76.51 128.19 69.98 124.03 C 66.72 121.96 65.11 120 63.56 115.84 C 63.46 115.57 63.36 115.29 63.26 115 L 36.49 115 z" />
  </svg>
</template>

<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  size?: number | string
}>()

const svgSize = computed(() => {
  const s = props.size ?? 24
  return typeof s === 'number' ? `${s}px` : s
})
</script>

<style scoped>
.brand-logo-icon {
  display: inline-block;
  flex-shrink: 0;
  vertical-align: middle;
}
.brand-logo-blue,
.brand-logo-green {
  transition: fill 0.3s ease;
}
.brand-logo-blue {
  fill: var(--brand-logo-blue, #122E8A);
}
.brand-logo-green {
  fill: var(--brand-logo-green, #10B981);
}
</style>
