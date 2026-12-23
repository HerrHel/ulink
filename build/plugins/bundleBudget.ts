import type { Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import {
  evaluateBudget,
  formatViolation,
  kb,
  type AssetStat,
  type BundleBudget,
  type ChunkStat,
} from '../bundleBudget';
import { writeBuildReport } from '../report';

export interface BundleBudgetPluginOptions {
  /** build/bundle-budget.json 的绝对路径 */
  budgetFile: string;
  /** strict：超预算让构建失败（CI 设 ULINK_BUILD_STRICT=1）；否则只告警 */
  strict: boolean;
}

const gz = (s: string | Uint8Array) => gzipSync(typeof s === 'string' ? Buffer.from(s) : s).length;
const size = (s: string | Uint8Array) => (typeof s === 'string' ? Buffer.byteLength(s) : s.length);

/**
 * 包体硬预算插件：writeBundle 阶段（PurgeCSS、压缩都已完成，拿到的是最终产物）统计 gzip 体积，
 * 对照 build/bundle-budget.json 判定。报告写到 node_modules/.cache/ulink-build/bundle-budget.json，
 * **不进 dist**（不部署、不进 SW precache）。
 */
export function bundleBudgetPlugin(opts: BundleBudgetPluginOptions): Plugin {
  return {
    name: 'ulink-bundle-budget',
    apply: 'build',
    writeBundle(_options, bundle) {
      let budget: BundleBudget;
      try {
        budget = JSON.parse(readFileSync(opts.budgetFile, 'utf8')) as BundleBudget;
      } catch (e) {
        const msg = `[包体预算] 读取 ${opts.budgetFile} 失败：${(e as Error).message}`;
        if (opts.strict) this.error(msg);
        console.warn(msg);
        return;
      }

      const chunks: ChunkStat[] = [];
      const assets: AssetStat[] = [];
      for (const item of Object.values(bundle)) {
        if (item.type === 'chunk') {
          if (!item.fileName.endsWith('.js')) continue;
          // 编辑器底层反向导入组件会导致冷启动时读取未初始化的 OrderedMap.empty。
          if (['prosemirror', 'tiptap-core', 'tiptap-extensions'].includes(item.name)
              && item.imports.some(file => /(?:^|\/)GroupEditor-/.test(file))) {
            this.error(`[分包依赖] ${item.name} 反向依赖 GroupEditor，请检查编辑器依赖的分组`);
          }
          const meta = (item as { viteMetadata?: { importedCss?: Set<string> } }).viteMetadata;
          chunks.push({
            fileName: item.fileName,
            name: item.name,
            isEntry: item.isEntry,
            imports: item.imports,
            css: meta?.importedCss ? [...meta.importedCss] : [],
            gzip: gz(item.code),
            raw: size(item.code),
          });
        } else if (item.fileName.endsWith('.css')) {
          assets.push({ fileName: item.fileName, gzip: gz(item.source), raw: size(item.source) });
        }
      }
      // workbox 运行时（sw.js / workbox-*.js）由 vite-plugin-pwa 在 closeBundle 另行生成，不在此 bundle 里，天然不计入

      const result = evaluateBudget(chunks, assets, budget);
      const reportPath = writeBuildReport('bundle-budget.json', {
        budgetFile: opts.budgetFile,
        entries: result.entries,
        totalJsGzip: result.totalJsGzip,
        violations: result.violations,
        nearLimit: result.nearLimit,
        staleOverrides: result.staleOverrides,
        chunks: result.chunks.map(({ fileName, name, gzip, raw, budget: b, isEntry }) => ({ fileName, name, isEntry, gzip, raw, budget: b })),
      });

      const lines = result.entries.map(
        (e) => `  首屏 ${e.entry}: JS ${kb(e.jsGzip)}（${e.chunks.length} 个 chunk）+ CSS ${kb(e.cssGzip)}，${e.requests} 个请求`,
      );
      console.log(`[包体预算] gzip 口径，JS 总量 ${kb(result.totalJsGzip)}；明细：${reportPath}\n${lines.join('\n')}`);
      for (const v of result.nearLimit) console.warn(`  △ 接近预算 ${formatViolation(v)}`);
      if (result.staleOverrides.length) {
        console.warn(`  △ chunkGzipOverrides 中这些 chunk 已不存在（分包改名？请清理或改名）：${result.staleOverrides.join(', ')}`);
      }
      if (!result.violations.length) return;

      const detail = result.violations.map((v) => `  ✖ ${formatViolation(v)}`).join('\n');
      const hint =
        '\n  处理：先看能否懒加载 / 拆包；确属合理增长，改 build/bundle-budget.json 并在 PR 说明原因。';
      if (opts.strict) this.error(`[包体预算] 超出 ${result.violations.length} 项：\n${detail}${hint}`);
      console.warn(`[包体预算] 超出 ${result.violations.length} 项（非 strict，仅告警）：\n${detail}${hint}`);
    },
  };
}
