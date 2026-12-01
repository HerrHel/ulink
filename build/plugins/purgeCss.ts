import type { Plugin } from 'vite';
import { PurgeCSS, type ComplexSafelist } from 'purgecss';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  extractDynamicClassPrefixes,
  findSuspectedFalsePurges,
  literalIndex,
  type FindSuspectsOptions,
  type SuspectedFalsePurge,
} from '../cssAudit';
import { writeBuildReport } from '../report';

/** PurgeCSS 扫描的内容源（相对仓库根；构建总在仓库根执行） */
export const PURGECSS_CONTENT = [
  './about.html',
  './app.html',
  './src/**/*.vue',
  './src/**/*.js',
  './src/**/*.ts',
];

/**
 * 动态 class 白名单。**改这里之前先看构建输出的「PurgeCSS 审计」**：
 * 它会列出被删除且命中源码里动态前缀（`xxx-${}`、`'xxx-' +`）的选择器。
 */
export const PURGECSS_SAFELIST: ComplexSafelist = {
  standard: [
    'open', 'show', 'active', 'visible', 'dragging',
    'card-expanded', 'group-expanded', 'card-selected',
    'list-item', 'resize-handle', 'no-drag', 'confirm-foot',
    'cat-sort-list', 'cat-placeholder', 'cat-dragging', 'drag-handle',
    'resizeLeft', 'resizeRight',
    'dead-link-badge', 'gfw-blocked-badge',
    // TipTap / ProseMirror 运行时注入的 class
    'is-editor-empty', 'ProseMirror-selectednode',
    /^modal-/, /^sp-/, /^settings-/, /^ctx-/, /^as-/, /^mfb-/,
    /^vs-/, /^bmp-/, /^attr-/, /^batch-/, /^search-/,
    /^detail-/, /^rail-/, /^card-/, /^group-/,
    /^ft-/, /^btn-/, /^form-/, /^check-/,
    /^toast-/, /^confirm-/, /^dp-/, /^overlay/,
    /^icon-/, /^flex-/, /^mb-/, /^mt-/, /^pt-/, /^text-/,
    /^cmd-/, /^ssp-/, /^code-/,
    // Vue Transition 动态生成的 class（name="cpalette"/"drawer"）
    /^cpalette-/, /^drawer-/,
    // HistoryPanel diff-* 动态拼接 class
    /^diff-/,
    /^brand-logo-/,
    /^share-/,
    /^bm/,
    // 2026-12-01 误杀审计补漏：SettingsBillingTab `'status-' + tx.status`；
    // UserPopover `<Transition name="up-popover">` 生成的 up-popover-enter/leave-*
    /^status-/, /^up-popover-/,
  ],
  deep: [/expanded/, /active/, /open/, /show/, /visible/, /view-transition/, /theme-transition/],
  variables: [/^--brand-logo-/],
};

/**
 * 已确认是死代码、允许被删除的 class（精确名）。审计把它们从「疑似误杀」里剔除。
 * 只在确认「源码里确实没有任何地方会拼出这个 class」后再加，并写明原因。
 */
export const PURGE_AUDIT_IGNORE: ReadonlySet<string> = new Set<string>([]);

export interface PurgeCssPluginOptions {
  /** 仓库根绝对路径（扫描动态前缀用） */
  root: string;
  /**
   * strict：实际被净化的 CSS 里出现疑似误杀 → 构建失败（CI 设 ULINK_BUILD_STRICT=1）。
   * 非 strict 只打印告警。
   */
  strict: boolean;
}

function walkSources(dir: string, out: string[]): void {
  let entries: import('node:fs').Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.name === 'node_modules' || e.name === '__tests__' || e.name.startsWith('.')) continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) walkSources(p, out);
    else if (/\.(vue|ts|js)$/.test(e.name)) out.push(p);
  }
}

/** 读入 PURGECSS_CONTENT 覆盖范围内的源码，汇总动态 class 前缀与字面 class 索引 */
function scanSources(root: string): { prefixes: Set<string>; isLiteral: (c: string) => boolean } {
  const files: string[] = [resolve(root, 'about.html'), resolve(root, 'app.html')];
  walkSources(resolve(root, 'src'), files);
  const prefixes = new Set<string>();
  const texts: string[] = [];
  for (const f of files) {
    let text = '';
    try {
      text = readFileSync(f, 'utf8');
    } catch {
      continue;
    }
    texts.push(text);
    for (const p of extractDynamicClassPrefixes(text)) prefixes.add(p);
  }
  return { prefixes, isLiteral: literalIndex(texts.join('\n')) };
}

interface AuditFileEntry {
  file: string;
  /** purged：本次真的净化并写回产物；dry-run：含 scoped 规则未净化，只做预估 */
  mode: 'purged' | 'dry-run' | 'unchanged';
  bytes: number;
  bytesAfterPurge: number;
  rejected: number;
  suspected: SuspectedFalsePurge[];
}

export function purgeCssPlugin(opts: PurgeCssPluginOptions): Plugin {
  return {
    name: 'vite-plugin-purgecss',
    async generateBundle(_, bundle) {
      const audit: AuditFileEntry[] = [];
      /** 实际净化文件的被删选择器（误杀判定要等源码前缀收集完再统一做） */
      const rejectedOf = new Map<AuditFileEntry, string[]>();
      const scoped: { fileName: string; raw: string }[] = [];

      for (const fileName of Object.keys(bundle)) {
        if (fileName.endsWith('.css')) {
          const chunk = bundle[fileName];
          if (chunk.type === 'asset' && typeof chunk.source === 'string') {
            const raw = chunk.source as string

            // Vue scoped CSS 带 [data-v-*]：PurgeCSS 8 无法正确匹配，而「剥离全部 hash
            // 再逐条恢复」会把每个 hash 叠加到每条选择器（.a[data-v-A][data-v-B]），
            // 体积反而变大 → 命中 newSize<originalSize 假分支，主 CSS 实际从未净化；
            // 一旦体积条件反转还会让全站 scoped 规则失效。这里直接跳过 scoped CSS
            // （保持现状：不净化但绝不改坏），全局 CSS 仍继续 Purge。
            // 2026-12-01 审计：Vite 会把全局样式与组件 scoped 样式合进同一个 CSS 产物，
            // 因此目前**所有** CSS 产物都含 [data-v-，PurgeCSS 实际全部跳过；这些文件改走
            // 下方 dry-run，只出报告（可省多少、有无疑似误杀），产物逐字不变。
            if (raw.includes('[data-v-')) {
              scoped.push({ fileName, raw })
              continue
            }

            const result = await new PurgeCSS().purge({
              content: PURGECSS_CONTENT,
              css: [{ raw }],
              safelist: PURGECSS_SAFELIST,
              variables: true,
              rejected: true,
            })

            if (result[0] && result[0].css) {
              const purged = result[0].css as string
              const originalSize = raw.length
              const newSize = purged.length
              const applied = newSize < originalSize
              if (applied) {
                chunk.source = purged
                console.log(`[PurgeCSS] ${fileName}: ${(originalSize/1024).toFixed(1)}KB → ${(newSize/1024).toFixed(1)}KB (${Math.round((1 - newSize/originalSize) * 100)}% reduced)`);
              }
              const entry: AuditFileEntry = {
                file: fileName,
                mode: applied ? 'purged' : 'unchanged',
                bytes: originalSize,
                bytesAfterPurge: applied ? newSize : originalSize,
                rejected: result[0].rejected?.length ?? 0,
                suspected: [],
              }
              audit.push(entry)
              rejectedOf.set(entry, result[0].rejected ?? [])
            }
          }
        }
      }

      // ── 误杀审计 ──
      const { prefixes, isLiteral } = scanSources(opts.root);
      const suspectOpts: FindSuspectsOptions = {
        safelist: PURGECSS_SAFELIST.standard ?? [],
        isLiteral,
        ignore: PURGE_AUDIT_IGNORE,
      };
      for (const [entry, rejected] of rejectedOf) {
        entry.suspected = findSuspectedFalsePurges(rejected, prefixes, suspectOpts);
      }

      // scoped 混合文件 dry-run：greedy 白名单按 data-v-* 属性整条保留 scoped 规则，
      // 只评估全局规则；一次调用处理全部文件（内容源只扫描一遍）。结果不写回产物。
      if (scoped.length) {
        const results = await new PurgeCSS().purge({
          content: PURGECSS_CONTENT,
          css: scoped.map(({ raw }) => ({ raw })),
          safelist: { ...PURGECSS_SAFELIST, greedy: [/^data-v-/] },
          // variables 分析的内部状态跨多个 css 条目累积，dry-run 关闭避免串味
          variables: false,
          rejected: true,
        });
        results.forEach((r, i) => {
          const { fileName, raw } = scoped[i];
          audit.push({
            file: fileName,
            mode: 'dry-run',
            bytes: raw.length,
            bytesAfterPurge: r.css.length,
            rejected: r.rejected?.length ?? 0,
            suspected: findSuspectedFalsePurges(r.rejected ?? [], prefixes, suspectOpts),
          });
        });
      }

      const sum = (k: 'bytes' | 'bytesAfterPurge', mode: AuditFileEntry['mode']) =>
        audit.filter((a) => a.mode === mode).reduce((n, a) => n + a[k], 0);
      const realSuspects = audit.filter((a) => a.mode === 'purged').flatMap((a) => a.suspected.map((s) => ({ file: a.file, ...s })));
      const dryRunSuspects = audit.filter((a) => a.mode === 'dry-run').flatMap((a) => a.suspected.map((s) => ({ file: a.file, ...s })));
      const dryBefore = sum('bytes', 'dry-run');
      const dryAfter = sum('bytesAfterPurge', 'dry-run');

      const reportPath = writeBuildReport('purgecss-audit.json', {
        dynamicPrefixes: [...prefixes].sort(),
        files: audit.sort((a, b) => b.bytes - a.bytes),
      });
      console.log(
        `[PurgeCSS 审计] 实际净化 ${audit.filter((a) => a.mode === 'purged').length} 个文件，` +
        `疑似误杀 ${realSuspects.length} 处；含 scoped 未净化 ${scoped.length} 个文件` +
        (scoped.length ? `（dry-run：${(dryBefore / 1024).toFixed(1)}KB → ${(dryAfter / 1024).toFixed(1)}KB，若启用其中疑似误杀 ${dryRunSuspects.length} 处）` : '') +
        `。明细：${reportPath}`,
      );
      for (const s of realSuspects.slice(0, 20)) {
        console.warn(`  ⚠ 疑似误杀 ${s.file}: ${s.selector}（.${s.className} 命中源码动态前缀 "${s.prefix}"）`);
      }
      if (realSuspects.length && opts.strict) {
        this.error(
          `[PurgeCSS 审计] ${realSuspects.length} 条被删除的规则命中源码里的动态 class 前缀，疑似误杀。` +
          `把前缀加进 build/plugins/purgeCss.ts 的 PURGECSS_SAFELIST，或确认是死代码后加进 PURGE_AUDIT_IGNORE。`,
        );
      }
    }
  };
}
