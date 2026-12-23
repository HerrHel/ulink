/**
 * 生成云函数目录里「由 TS 真源派生」的 JS 文件
 *
 * 真源 → 派生文件的对应关系在 scripts/fn-asset-jobs.mjs（新增派生文件改那里）。
 *
 * 为什么不是手抄一份：ssrf-guard 是 SSRF 防御的唯一真源，53 个单测覆盖的是 TS 那份；
 * 手抄 JS 迟早会和真源漂移（历史上内联镜像就出过这个问题，见 P2-6）。esbuild 只做
 * 类型剥离 + CJS 打包，不改逻辑。
 *
 * 用法: node scripts/build-fn-assets.mjs
 */
import { writeFileSync, existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { JOBS, renderFnAsset } from './fn-asset-jobs.mjs'


// 用 esbuild 的 JS API（buildSync）而不是 `node node_modules/esbuild/bin/esbuild`：
// 该 bin 在 Windows 上是 JS shim、在 Linux 上是 ELF 原生二进制，
// 用 node 执行会在 CI 上直接 SyntaxError（2026-11-09 实际踩到）。
// JS API 跨平台一致，也不依赖 npx 的临时下载。

// 生成计数：结尾汇总打印，便于 CI 日志快速确认本轮实际生成了多少派生资产。
let generated = 0

for (const job of JOBS) {
  const src = resolve(job.from)
  const out = resolve(job.to)
  if (!existsSync(src)) {
    // CI 用 `node build-fn-assets.mjs && git diff --exit-code` 做派生资产漂移守卫：
    // 源缺失若 continue 静默跳过，对应派生 JS 会缺文件却仍绿灯，部署到半成品。
    // 因此硬失败，逼出真源路径错误 / 误删。
    console.error(`✖ 找不到源 ${job.from}（目标 ${job.to}），拒绝静默跳过`)
    process.exit(1)
  }
  writeFileSync(out, renderFnAsset(job).code, 'utf8')
  console.log(`✔ ${job.to} ← ${job.from}`)
  generated++
}

// CI 日志汇总：数量异常（如 0）一眼可见，配合前面的 git diff 守卫定位漂移/缺源。
console.log(`生成完成：共 ${generated} 个派生资产`)
