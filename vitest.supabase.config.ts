// ⚠️ 临时配置（Supabase 退役 P2 → P4 删除，见 docs/SUPABASE_RETIREMENT.md）
//
// 2026-11-29 起默认 vitest.config.ts 已是**生产形态**（VITE_BACKEND=cloudbase）。本配置反向覆盖，
// 把整个单测集在**历史 Supabase 形态**下再跑一遍，只作 P3「逐模块删 Supabase 分支」期间的安全网：
// 删某个模块的 Supabase 分支时，同步删掉这里会因此失效的用例；P3 结束、src/ 里不再有
// isCloudBaseBackend() 分叉后，本文件、test:legacy-supabase 脚本与 CI unit-legacy-supabase 一并删除。
//
// 历史：本文件原名 vitest.cloudbase.config.ts（2026-11-14 #20），当时默认套件是 Supabase 形态、
// 本文件负责补跑生产形态；P2 把两者对调，并沿用原先「全量 + 显式排除」的约定。
import { defineConfig, mergeConfig } from 'vitest/config'
import baseConfig from './vitest.config'

export default mergeConfig(
  baseConfig,
  defineConfig({
    test: {
      // 与翻转前的默认套件逐项一致：后端开关为空、不给 CloudBase 环境 ID / publishable key
      // （isCloudBaseConfigured=false），Supabase 假凭证沿用基础配置。
      env: {
        VITE_BACKEND: '',
        VITE_CLOUDBASE_ENV_ID: '',
        VITE_PUBLISHABLE_KEY: '',
      },
      // 覆盖率只在默认（生产形态）套件里判，这里不收集。
      coverage: { enabled: false },
      include: ['src/__tests__/**/*.test.ts'],
      exclude: [
        '**/node_modules/**',
        '**/dist/**',
        // 只能单形态的测试写在这里并注明原因，不要靠白名单悄悄不跑。
      ],
    },
  }),
)
