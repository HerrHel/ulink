/**
 * 包体硬预算（Bundle Budget）—— 纯函数核心，无 IO，单测见 src/__tests__/build/bundleBudget.test.ts。
 *
 * 目标：防止「功能越加首屏越慢」。三类预算，全部按 **gzip 字节** 计（贴近实际传输）：
 * 1. 首屏（per entry）：入口 chunk + 其**静态 import 闭包**（= HTML 里的 modulepreload 集合）
 *    的 JS 总量、这些 chunk 引入的 CSS 总量、首屏请求数；
 * 2. 单 chunk 上限：任何一个 chunk（含懒加载）不得超过默认上限，大库可在 overrides 单独放宽；
 * 3. JS 总量：所有 chunk 之和，防懒加载侧无限膨胀。
 *
 * 预算文件：build/bundle-budget.json。超预算时：本地构建只告警；CI（ULINK_BUILD_STRICT=1）构建失败。
 * 合理增长需要**改预算文件并在 PR 里说明原因**——这正是预算的意义：增长要被看见、被决策。
 */

export interface ChunkStat {
  fileName: string;
  /** 去 hash 的 chunk 名（rollup chunk.name） */
  name: string;
  isEntry: boolean;
  /** 静态 import 的 chunk fileName */
  imports: string[];
  /** 该 chunk 引入的 CSS 产物 fileName */
  css: string[];
  gzip: number;
  raw: number;
}

export interface AssetStat {
  fileName: string;
  gzip: number;
  raw: number;
}

export interface EntryBudget {
  jsGzip: number;
  cssGzip: number;
  requests: number;
}

export interface BundleBudget {
  entries: Record<string, EntryBudget>;
  chunkGzipMax: number;
  chunkGzipOverrides?: Record<string, number>;
  totalJsGzip: number;
}

export interface EntryUsage {
  entry: string;
  jsGzip: number;
  jsRaw: number;
  cssGzip: number;
  cssRaw: number;
  requests: number;
  chunks: string[];
  css: string[];
}

export interface Violation {
  kind: 'entry-js' | 'entry-css' | 'entry-requests' | 'chunk' | 'total-js' | 'missing-entry';
  target: string;
  actual: number;
  budget: number;
}

export interface BudgetResult {
  entries: EntryUsage[];
  totalJsGzip: number;
  chunks: (ChunkStat & { budget: number })[];
  violations: Violation[];
  /** 已用到预算 97% 以上（未超）的项，提前预警（预算按实测 +5% 定，基线约在 95%） */
  nearLimit: Violation[];
  /** chunkGzipOverrides 里在产物中找不到的 chunk 名（分包改名后预算条目失效，应清理或改名） */
  staleOverrides: string[];
}

/** 入口的首屏集合：入口 chunk + 静态 import 闭包，CSS 为这些 chunk 引入 CSS 的并集 */
export function initialSetOf(entry: ChunkStat, byFile: ReadonlyMap<string, ChunkStat>): { chunks: ChunkStat[]; css: string[] } {
  const seen = new Set<string>();
  const css = new Set<string>();
  const out: ChunkStat[] = [];
  const stack = [entry.fileName];
  while (stack.length) {
    const f = stack.pop() as string;
    if (seen.has(f)) continue;
    seen.add(f);
    const c = byFile.get(f);
    if (!c) continue;
    out.push(c);
    c.css.forEach((x) => css.add(x));
    c.imports.forEach((x) => stack.push(x));
  }
  return { chunks: out, css: [...css] };
}

const NEAR_RATIO = 0.97;

export function evaluateBudget(chunks: ChunkStat[], assets: AssetStat[], budget: BundleBudget): BudgetResult {
  const byFile = new Map(chunks.map((c) => [c.fileName, c]));
  const assetByFile = new Map(assets.map((a) => [a.fileName, a]));
  const violations: Violation[] = [];
  const nearLimit: Violation[] = [];
  const check = (v: Violation) => {
    if (v.actual > v.budget) violations.push(v);
    else if (v.actual > v.budget * NEAR_RATIO) nearLimit.push(v);
  };

  const entries: EntryUsage[] = [];
  for (const [entryName, eb] of Object.entries(budget.entries)) {
    const entry = chunks.find((c) => c.isEntry && c.name === entryName);
    if (!entry) {
      violations.push({ kind: 'missing-entry', target: entryName, actual: 0, budget: 0 });
      continue;
    }
    const set = initialSetOf(entry, byFile);
    const cssStats = set.css.map((f) => assetByFile.get(f)).filter((a): a is AssetStat => !!a);
    const usage: EntryUsage = {
      entry: entryName,
      jsGzip: set.chunks.reduce((n, c) => n + c.gzip, 0),
      jsRaw: set.chunks.reduce((n, c) => n + c.raw, 0),
      cssGzip: cssStats.reduce((n, a) => n + a.gzip, 0),
      cssRaw: cssStats.reduce((n, a) => n + a.raw, 0),
      requests: set.chunks.length + cssStats.length,
      chunks: set.chunks.map((c) => c.fileName).sort(),
      css: cssStats.map((a) => a.fileName).sort(),
    };
    entries.push(usage);
    check({ kind: 'entry-js', target: entryName, actual: usage.jsGzip, budget: eb.jsGzip });
    check({ kind: 'entry-css', target: entryName, actual: usage.cssGzip, budget: eb.cssGzip });
    check({ kind: 'entry-requests', target: entryName, actual: usage.requests, budget: eb.requests });
  }

  const overrides = budget.chunkGzipOverrides ?? {};
  const withBudget = chunks.map((c) => ({ ...c, budget: overrides[c.name] ?? budget.chunkGzipMax }));
  for (const c of withBudget) check({ kind: 'chunk', target: `${c.name} (${c.fileName})`, actual: c.gzip, budget: c.budget });

  const totalJsGzip = chunks.reduce((n, c) => n + c.gzip, 0);
  check({ kind: 'total-js', target: 'all chunks', actual: totalJsGzip, budget: budget.totalJsGzip });

  const names = new Set(chunks.map((c) => c.name));
  return {
    entries,
    totalJsGzip,
    chunks: withBudget.sort((a, b) => b.gzip - a.gzip),
    violations,
    nearLimit,
    staleOverrides: Object.keys(overrides).filter((n) => !names.has(n)),
  };
}

export const kb = (n: number): string => `${(n / 1024).toFixed(1)}KB`;

export function formatViolation(v: Violation): string {
  if (v.kind === 'missing-entry') return `入口「${v.target}」在产物中不存在（预算文件里的入口名需与 rollupOptions.input 的 key 一致）`;
  const label = { 'entry-js': '首屏 JS', 'entry-css': '首屏 CSS', 'entry-requests': '首屏请求数', chunk: '单 chunk', 'total-js': 'JS 总量' }[v.kind];
  const fmt = v.kind === 'entry-requests' ? String : kb;
  return `${label} ${v.target}: ${fmt(v.actual)} / 预算 ${fmt(v.budget)}`;
}
