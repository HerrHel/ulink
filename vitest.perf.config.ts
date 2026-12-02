import { defineConfig } from 'vitest/config'

/**
 * vitest.perf.config.ts — 万级规模检索性能对比（`npm run bench:search`）。
 * 与默认套件分离：纯测量、无断言门槛，避免机器负载抖动在 CI（failOnFlakyTests）里误红。
 * 规模可用环境变量 LV_BENCH_N 调整（默认 10000）。
 */
export default defineConfig({
  test: {
    globals: true,
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'http://localhost:3000' } },
    setupFiles: ['./src/__tests__/setup.ts'],
    include: ['src/__tests__/perf/*.perf.ts'],
    testTimeout: 600000,
  },
})
