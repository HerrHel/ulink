import type { Plugin } from 'vite';
import { zh } from '../../src/locales/zh';

/**
 * 中文文案按需拆包（2026-12-22，仅构建期；开发与单测仍整包加载，locales 源文件无需任何标注）。
 *
 * 中文包是全站取词的回退源，原先整包进首屏，其中大半只在设置 / AI / 收银台等懒加载界面里用到。
 * 做法：
 *  - src/i18n/index.ts 引到的 zh 换成「首屏核心」= 全集 − LAZY_NAMESPACES（CORE_KEYS 里点名的键除外）；
 *  - 扫描每个源码模块里的文案键，凡用到不在核心里的，就给该模块加一条对应文案分包的 import。
 *
 * ES 模块保证依赖先执行，所以用到某段文案的代码运行时它必然已注册——不存在「先显示键名再补上」的窗口。
 * 首屏模块若用到懒加载命名空间里的新键，不会出错，只是那整段文案会被拖回首屏（包体预算会报警），
 * 此时把键加进 CORE_KEYS 即可。
 *
 * ⚠️ 识别依据是源码里的字面量（完整键，或 `ai.foo.` 这类前缀）。命名空间本身不能用变量拼。
 */

export const LAZY_NAMESPACES = [
  'ai', 'aiCmd', 'settings', 'purchase', 'apiTokens', 'e2e', 'vaultModal', 'recoveryKey', 'extPanel', 'shortcut',
  'importGuide', 'messages',
] as const;

/** 属于懒加载命名空间、但首屏代码就要用的键 */
export const CORE_KEYS: readonly string[] = [
  'ai.cardAttached', 'ai.searchSuggestPrompt', 'ai.trialExhaustedAction', 'ai.trialExhaustedToast',
  'extPanel.credNeedE2E',
  'settings.aiDisabledTip', 'settings.feedback', 'settings.loginRegister',
  'vaultModal.dataUnreadable', 'vaultModal.keyMismatch', 'vaultModal.lockedCannotOpen',
];

type Dict = { [k: string]: string | Dict };

export function flattenKeys(d: Dict, prefix = ''): string[] {
  return Object.entries(d).flatMap(([k, v]) =>
    typeof v === 'string' ? [prefix + k] : flattenKeys(v, `${prefix}${k}.`));
}

/** 按键筛选，保留嵌套结构（省去重复前缀的字节） */
export function pickKeys(d: Dict, keep: (key: string) => boolean, prefix = ''): Dict {
  const out: Dict = {};
  for (const [k, v] of Object.entries(d)) {
    if (typeof v === 'string') {
      if (keep(prefix + k)) out[k] = v;
    } else {
      const sub = pickKeys(v, keep, `${prefix}${k}.`);
      if (Object.keys(sub).length) out[k] = sub;
    }
  }
  return out;
}

const full = zh as unknown as Dict;
const allKeys = new Set(flattenKeys(full));
const lazyNs = new Set<string>(LAZY_NAMESPACES);
const coreKeys = new Set(CORE_KEYS);
const isLazyKey = (key: string) => lazyNs.has(key.split('.')[0]) && !coreKeys.has(key);
const lazyKeys = [...allKeys].filter(isLazyKey);

const LITERAL_RE = new RegExp(`["'\`]((?:${LAZY_NAMESPACES.join('|')})\\.[\\w.]*)`, 'g');

/** 这段代码需要哪些懒加载文案分包 */
export function lazyNamespacesUsed(code: string): string[] {
  const used = new Set<string>();
  for (const [, literal] of code.matchAll(LITERAL_RE)) {
    const ns = literal.split('.')[0];
    if (used.has(ns)) continue;
    // 完整键看它自己；否则当作拼接前缀，命中任一懒加载键就算用到
    const need = allKeys.has(literal) ? isLazyKey(literal) : lazyKeys.some((k) => k.startsWith(literal));
    if (need) used.add(ns);
  }
  return [...used];
}

const CORE_ID = '\0ulink-locale:core';
const PART_PREFIX = 'virtual:ulink-locale/';

export function localeSplitPlugin(): Plugin {
  let i18nPath = '';
  let srcDir = '';
  return {
    name: 'locale-split',
    apply: 'build',
    enforce: 'post',
    configResolved(c) {
      srcDir = `${c.root.replace(/\\/g, '/')}/src/`;
      i18nPath = `${srcDir}i18n/index.ts`;
    },
    resolveId: {
      order: 'pre',
      handler(id, importer) {
        if (id.startsWith(PART_PREFIX)) return `\0${id}`;
        if (id === '../locales/zh.js' && importer?.replace(/\\/g, '/') === i18nPath) return CORE_ID;
        return null;
      },
    },
    load(id) {
      if (id === CORE_ID) {
        return `export const zh = ${JSON.stringify(pickKeys(full, (k) => !isLazyKey(k)))}`;
      }
      if (id.startsWith(`\0${PART_PREFIX}`)) {
        const ns = id.slice(PART_PREFIX.length + 1);
        const part = pickKeys(full, (k) => isLazyKey(k) && k.startsWith(`${ns}.`));
        return {
          code: `import { registerZhMessages } from ${JSON.stringify(i18nPath)};\nregisterZhMessages(${JSON.stringify(part)});`,
          moduleSideEffects: true,
        };
      }
      return null;
    },
    transform(code, id) {
      const file = id.replace(/\\/g, '/');
      if (!file.startsWith(srcDir) || !/\.(?:ts|vue)(?:$|\?)/.test(file) || /[?&]type=style/.test(file)) return null;
      if (file.startsWith(`${srcDir}locales/`) || file.startsWith(i18nPath)) return null;
      const used = lazyNamespacesUsed(code);
      if (!used.length) return null;
      // 接在首行之前且不换行，行号不变，无需重算 sourcemap
      return { code: used.map((ns) => `import ${JSON.stringify(PART_PREFIX + ns)};`).join('') + code, map: null };
    },
  };
}
