/**
 * PurgeCSS 误杀审计（纯函数，无 IO，单测见 src/__tests__/build/cssAudit.test.ts）。
 *
 * 误杀从哪来：PurgeCSS 只认「源码里字面出现过的 class 名」。运行时拼出来的 class
 * （`status-${s}`、`'is-' + mode`、`<Transition name="x">` 生成的 `x-enter-from`）在源码里
 * 只有前缀，没有完整名字，对应规则会被删掉，而构建、类型检查、单测全都不会报错——
 * 只有用户看到样式丢了才发现。
 *
 * 判定思路：
 * 1. 从源码里收集「动态 class 前缀」：模板字面量 `xxx-${`、字符串拼接 `'xxx-' +`、
 *    Vue `<Transition name="xxx">`（→ `xxx-`）；
 * 2. PurgeCSS 以 `rejected: true` 运行，拿到被删除的选择器；
 * 3. 对每条被删选择器找「元凶 class」：源码里没有字面出现、也不在白名单里的 class
 *    （其余 class 是无辜的，选择器是因为别的部分被删）；
 * 4. 元凶 class 以某个动态前缀开头 → 「疑似误杀」。
 * 修法二选一：把前缀加进 build/plugins/purgeCss.ts 的 PURGECSS_SAFELIST，或把动态拼接
 * 改成完整字面量映射（`{ ok: 'card-ok', bad: 'card-bad' }[state]`，PurgeCSS 就能扫到）。
 */

/** 太短/太泛的前缀（如 `a-`、`v-`）误报率高，这里只看长度 ≥ 3（含连字符）的前缀 */
const MIN_PREFIX_LEN = 3;

/**
 * 从一段源码里提取动态 class 前缀。
 * 只认以 `-` 或 `_` 结尾的前缀（class 命名惯例），避免把 URL/路径片段当前缀。
 */
export function extractDynamicClassPrefixes(source: string): Set<string> {
  const out = new Set<string>();
  const add = (p: string) => {
    if (p.length >= MIN_PREFIX_LEN) out.add(p);
  };
  // 模板字面量插值：`card-${x}` / `is-${a} bm-${b}` —— 前缀紧贴 `${`
  const tpl = /(?:^|[\s`'"])([A-Za-z_][\w-]*[-_])\$\{/g;
  // 字符串拼接：'card-' + x / "is-" + y
  const concat = /['"]([A-Za-z_][\w-]*[-_])['"]\s*\+/g;
  for (const re of [tpl, concat]) {
    let m: RegExpExecArray | null;
    while ((m = re.exec(source))) add(m[1]);
  }
  // Vue 过渡：<Transition name="drawer"> / <TransitionGroup name="list"> → drawer-enter-from 等
  const transition = /<(?:Transition|TransitionGroup|transition|transition-group)\b[^>]*?\sname=["']([\w-]+)["']/g;
  let t: RegExpExecArray | null;
  while ((t = transition.exec(source))) add(`${t[1]}-`);
  return out;
}

/** 选择器里的 class 名（忽略转义序列，Tailwind 式 `\:` 在本项目不存在） */
export function classNamesOfSelector(selector: string): string[] {
  const out: string[] = [];
  const re = /\.(-?[_a-zA-Z][\w-]*)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(selector))) out.push(m[1]);
  return out;
}

/** 白名单（PurgeCSS safelist.standard 形态）是否覆盖某个 class */
export function isSafelistedClass(className: string, standard: ReadonlyArray<string | RegExp>): boolean {
  return standard.some((s) => (typeof s === 'string' ? s === className : s.test(className)));
}

/** 生成「class 是否在源码里字面出现」的判定器（与 PurgeCSS 默认抽取器一致：按 [\w-] 边界整词匹配） */
export function literalIndex(corpus: string): (className: string) => boolean {
  const words = new Set(corpus.match(/[\w-]+/g) ?? []);
  return (className) => words.has(className);
}

export interface SuspectedFalsePurge {
  selector: string;
  className: string;
  prefix: string;
}

export interface FindSuspectsOptions {
  /** 白名单（PurgeCSS safelist.standard） */
  safelist?: ReadonlyArray<string | RegExp>;
  /** class 是否在源码里字面出现（出现即无辜） */
  isLiteral?: (className: string) => boolean;
  /** 已确认是死代码、允许删除的 class 名（精确匹配） */
  ignore?: ReadonlySet<string>;
}

/**
 * 在被删除的选择器里找疑似误杀。
 * @param rejected PurgeCSS `rejected: true` 返回的选择器
 * @param prefixes extractDynamicClassPrefixes 汇总的动态前缀
 */
export function findSuspectedFalsePurges(
  rejected: readonly string[],
  prefixes: Iterable<string>,
  opts: FindSuspectsOptions = {},
): SuspectedFalsePurge[] {
  const { safelist = [], isLiteral = () => false, ignore = new Set<string>() } = opts;
  // 长前缀优先，报告里给出最具体的那个
  const sorted = [...prefixes].sort((a, b) => b.length - a.length);
  const out: SuspectedFalsePurge[] = [];
  for (const selector of rejected) {
    for (const className of classNamesOfSelector(selector)) {
      if (ignore.has(className) || isLiteral(className) || isSafelistedClass(className, safelist)) continue;
      const prefix = sorted.find((p) => className.startsWith(p) && className.length > p.length);
      if (prefix) {
        out.push({ selector, className, prefix });
        break;
      }
    }
  }
  return out;
}
