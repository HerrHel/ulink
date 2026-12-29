import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { VitePWA } from 'vite-plugin-pwa';
import { fileURLToPath } from 'node:url';
import pkg from './package.json';
import { buildInfoPlugin, createBuildMeta } from './build/plugins/buildInfo';
import { localeSplitPlugin } from './build/plugins/localeSplit';
import { bootShellPlugin } from './build/plugins/bootShell';
import { headersPlugin, securityMetaPlugin } from './build/plugins/securityHeaders';
import { purgeCssPlugin } from './build/plugins/purgeCss';
import { mpaAliasPlugin, rootAppCopyPlugin } from './build/plugins/mpa';
import { legalDocsPlugin } from './build/plugins/legal/index';
import { metadataExtractorPlugin } from './build/plugins/metadataExtractor';
import { bundleBudgetPlugin } from './build/plugins/bundleBudget';
import { pwaOptions } from './build/pwa';
import { manualChunks } from './build/manualChunks';
import { compactPinyinPlugin } from './build/plugins/compactPinyin';
import { slimRdbClientPlugin } from './build/plugins/slimRdbClient';
import { openFlagPlugin } from './build/plugins/openFlag';

/**
 * Vite 配置（2026-12-01 起只做「装配」：插件实现在 build/plugins/，PWA 与分包在 build/pwa.ts、build/manualChunks.ts，说明见 AGENTS.md「构建系统」）。
 *
 * 插件顺序有语义，勿随意调整：
 * - purgeCssPlugin（generateBundle）必须在 VitePWA 之后注册、bundleBudgetPlugin（writeBundle）在其后统计
 *   ——预算看的是净化后的最终 CSS；
 * - bootShellPlugin 与 securityMetaPlugin 都在 transformIndexHtml 的 post 阶段：先挪样式表，再按最终内联脚本算 CSP 哈希；
 * - rootAppCopyPlugin（writeBundle）读取的是 securityMetaPlugin 注入 CSP 后落盘的 app.html。
 *
 * 构建门禁：环境变量 ULINK_BUILD_STRICT=1（CI build job 设置）时，包体超预算或 PurgeCSS 疑似误杀
 * 会让构建失败；本地默认只告警，报告落在 node_modules/.cache/ulink-build/。
 */

/** 以本配置文件为基准解析项目内路径（ESM 无 __dirname） */
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));

const STRICT = process.env.ULINK_BUILD_STRICT === '1';

/* 构建元数据（配置加载时求值一次）：define 与 /version.json 共用同一份 */
const meta = createBuildMeta(pkg.version);

export default defineConfig({
  define: {
    // Web 组件全部使用 script setup，Pinia 保留自己的 store 选项解析。
    __VUE_OPTIONS_API__: false,
    // 构建时注入版本信息：__BUILD_TIME__ 每次部署必变，设置面板显示以确认线上是否为最新构建
    __APP_VERSION__: JSON.stringify(pkg.version),
    // 与 /version.json 共用同一时刻，避免两处时间戳不一致
    __BUILD_TIME__: JSON.stringify(meta.buildTime),
    // 提交号（短）：设置面板直接显示，可与本地 `git rev-parse --short HEAD` 对照
    __GIT_COMMIT__: JSON.stringify(meta.commitShort),
  },
  plugins: [
    openFlagPlugin(),
    compactPinyinPlugin(),
    slimRdbClientPlugin(),
    legalDocsPlugin({ dir: here('./docs/legal') }),
    metadataExtractorPlugin(),
    vue(),
    VitePWA(pwaOptions),
    purgeCssPlugin({ root: here('.'), strict: STRICT }),
    mpaAliasPlugin(),
    rootAppCopyPlugin({ fallbackOutDir: here('./dist') }),
    headersPlugin(),
    localeSplitPlugin(),
    bootShellPlugin(),
    securityMetaPlugin(),
    buildInfoPlugin(meta),
    bundleBudgetPlugin({ budgetFile: here('./build/bundle-budget.json'), strict: STRICT }),
  ],
  root: '.',
  worker: { plugins: () => [compactPinyinPlugin()] },
  // 仅浏览器构建。CloudBase Web SDK 也静态导入小程序适配器及其流实现。
  resolve: {
    alias: [
      { find: /^@cloudbase\/adapter-wx_mp$/, replacement: here('./build/webOnlyAdapter.ts') },
      // 该包的 browser 字段指向 UMD，只能整包打入；改用同版本 ESM，
      // 用不到的部分才能剔除（补丁段由 slimRdbClientPlugin 剪掉）。
      { find: /^@cloudbase\/wx-cloud-client-sdk$/, replacement: here('./node_modules/@cloudbase/wx-cloud-client-sdk/lib/wxCloudClientSDK.esm.js') },
    ],
  },
  build: {
    outDir: 'dist',
    rollupOptions: {
      // 双入口：应用主体 app.html（/app；构建后由 rootAppCopyPlugin 复制为 index.html 承接 /），
      // 宣传页 about.html（/about，静态托管自动补 .html；dev/preview 由 mpaAliasPlugin 对齐）
      // ⚠️ input 的 key（landing / app）同时是 build/bundle-budget.json 里 entries 的 key
      input: {
        landing: here('./about.html'),
        app: here('./app.html'),
      },
      output: {
        entryFileNames: 'assets/[name]-[hash].js',
        chunkFileNames: 'assets/[name]-[hash].js',
        assetFileNames: 'assets/[name]-[hash][extname]',
        codeSplitting: {
          groups: [{ name: id => manualChunks(id) ?? null, includeDependenciesRecursively: false }],
        },
      }
    }
  },
  // 默认不自动打开浏览器：临时在其他端口起的服务不该弹网页；`npm run dev` 自带 --open
  server: {
    open: false,
  },
  preview: {},
});
