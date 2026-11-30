// 修复：vitest/config 在此版本不导出 UserConfig（tsconfig.e2e.json 纳入 *.config.ts 后暴露），
// 且本文件也从未用到该类型，删除以免类型门禁报错。
import { defineConfig } from 'vitest/config'
import vue from '@vitejs/plugin-vue'
import { fileURLToPath } from 'node:url'

// CI 分片：各分片只产出 blob（含覆盖率原始数据），不出报告、不判门槛；
// 由合并步骤 `vitest --merge-reports --coverage` 统一出报告并按全量判门槛。
// 单片只跑 1/N 的测试，覆盖率必然远低于门槛，若在分片里判会全部误红。
const isCoverageShard = process.env.VITEST_COVERAGE_SHARD === '1'

// 注入 @vitejs/plugin-vue：vitest 默认不继承 vite.config.ts 的 plugins，
// 缺它则 import *.vue 报 "Failed to parse ... Install @vitejs/plugin-vue"。
// 仅作用 .vue 文件，对纯 ts/js 测无副作用。
export default defineConfig({
  // 允许测试 import functions/_lib/（SSR 共享纯函数，无运行时依赖）。
  // 默认 vite fs.allow 不含 functions/，否则 SSR 测试会被 import-analysis 拒绝。
  server: { fs: { allow: ['./functions'] } },
  resolve: {
    alias: [
      // 让 vitest 看到 SSR 共享纯函数模块（Node ESM 解析 .ts 时不自动 .js → .ts，
      // 这里把 functions/_lib/* 显式映射到 .ts，避免 vite import-analysis 拒绝）
      {
        find: /.*functions[\\/]_lib[\\/]([^\\/]+)\.js$/,
        replacement: fileURLToPath(new URL('./functions/_lib/$1.ts', import.meta.url)),
      },
    ],
  },
  plugins: [vue()],
  test: {
    globals: true,
    environment: 'jsdom',
    environmentOptions: { jsdom: { url: 'http://localhost:3000' } },
    setupFiles: ['./src/__tests__/setup.js'],
    // 后端开关必须在测试里钉死，不能随开发机 .env.local 漂移。
    // 2026-11-29（Supabase 退役 P2，见 docs/SUPABASE_RETIREMENT.md）：默认套件翻转为**生产形态**
    // （VITE_BACKEND=cloudbase），覆盖率门槛也按生产形态计算。原 Supabase 形态降级为临时第二配置
    // vitest.supabase.config.ts（npm run test:legacy-supabase），P3 删完 Supabase 分支后随之删除。
    // VITE_PUBLISHABLE_KEY 给假值使 isCloudBaseConfigured=true：@cloudbase/js-sdk 在相关用例里被
    // mock 成 fake，init 不会真连网络，但要能走到「getCbDb() 返回 rdb builder」这条完整链路。
    //
    // Supabase 假凭证同理必须钉死（P3 前仍有遗留分支读它们）：`edgeFnUrl()` 读 VITE_SUPABASE_URL 拼 functions/v1/<fn>，
    // 本地 .env 有真值、CI 无 .env → 本地拼得出 endpoint、CI 返回 '' 抛「服务未就绪」，
    // 导致 mimoClient / jinaReader / videoExtract 三处集成断言「只在本地绿」。
    // 给假值而非留空，是为了与本地长期语义（isSupabaseConfigured === true）保持一致；
    // 测试全部 mock 网络，不会真的连这个域名。
    env: {
      VITE_BACKEND: 'cloudbase',
      VITE_SUPABASE_URL: 'https://test.supabase.co',
      VITE_SUPABASE_ANON_KEY: 'test-anon-key',
      VITE_CLOUDBASE_FN_BASE: 'https://test.ulink.ren',
      VITE_CLOUDBASE_ENV_ID: 'test-env',
      VITE_PUBLISHABLE_KEY: 'test-publishable-key',
    },
    // 默认 5s 对真实 PBKDF2（600K 迭代）× 多次派生的重测试过紧：低核/高负载机器上
    // 4s 级用例（useVault resetVaultWithRecoveryKey / forkPublicGroup 等）偶发超时红，
    // 且 stash 对照实验证明与改动无关（基线同样抖）。放宽到 30s 消除该类调度抖动。
    testTimeout: 30000,
    // 全量套件固定 8 并发：32 核机器默认并发（~16 worker）曾触发「worker 启动超时」
    // 环境 flake，此前靠 CLI 临时降 maxWorkers=2 绕开但全量拖慢到 ~6min。
    // 同子集控制变量实测（2026-10-20）：8 worker 34.8s vs 2 worker 72.8s（2.1x），
    // threads/forks 同速；8 并发下每文件固定开销摊薄膨胀 ~1.9x 但总吞吐净赚。
    // 机器纯 CPU 供给约 3-4 核是天花板，改动此值需全量复跑两轮验证 flake 不复现。
    maxWorkers: 8,
    // .claude/worktrees/** 兜底排除：长跑 worktree 残留目录（含 node_modules）曾被 vitest 误扫
    // 出 4994 测 4 fail（board-locks 第十轮 A2 段血泪），排除后残留不再污染基线
    // .workbuddy/** 兜底排除：该目录存的是会话备份（含 .vue/.test.ts 副本），
    // 曾被 vitest 误扫成 259 文件中的第 3 个失败项，污染基线
    // **/node_modules/** 递归排除：根级 node_modules 之外，cloudbase/functions/<fn>/node_modules
    // 是各云函数自带的依赖目录（构建期 --bundle 用，CI 不安装），其中 core-js-pure 自带
    // 名为 es.regexp.test.js 的源文件，会被当成测试文件扫出「7 个 suite 失败」——
    // 本地基线因此长期红、而 CI 绿，两边结论对不上。用 ** 一次覆盖所有层级。
    exclude: ['e2e/**', '**/node_modules/**', '.claude/worktrees/**', '.workbuddy/**'],
    coverage: {
      provider: 'v8',
      reporter: isCoverageShard ? [] : ['text', 'json', 'html'],
      exclude: [
        '**/node_modules/',
        'src/__tests__/',
        '**/*.test.js',
        'e2e/',
      ],
      // #54（审计 2026-11-14）：coverage 此前无 thresholds 且从不进 CI，覆盖率断崖下跌无红灯。
      // 2026-11-17 按 CI 实测基线（run 44101653726：Stmts 77.44 / Branch 67.58 / Funcs 74.17 /
      // Lines 80.02）锁定为「略低于实际值」约 2 个点：正常波动不红，明显下滑即红。
      // 覆盖率持续上升后可同步上调；CI 接入见 ci.yml 的 coverage job（合并 unit 3 分片后判门槛）。
      thresholds: isCoverageShard ? undefined : {
        lines: 78,
        functions: 72,
        branches: 65,
        statements: 75,
      },
    },
  },
})