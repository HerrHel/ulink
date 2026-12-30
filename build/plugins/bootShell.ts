import type { Plugin } from 'vite';
import { createHash } from 'node:crypto';

/**
 * 静态首屏（2026-12-22）：app.html 里（#app 之前）写死一份外壳骨架 + 内联样式，HTML 一到就能画，
 * 不等 CSS / JS；本地书签读完后由 src/lib/bootShell.ts 撤掉。这里负责两件构建期的事：
 *  1. 把主样式表从 <head> 挪到 #app 之后 —— head 里的样式表会挡住首次绘制；放在骨架后面只挡
 *     它后面的内容。样式表仍会阻塞其后的模块脚本执行，所以应用挂载时样式必然就绪，不会裸奔闪烁。
 *  2. 计算页面内联脚本的 CSP 哈希 —— 主题必须在首次绘制前定下来，否则深色用户会闪一下浅色。
 *     只放行内容完全一致的脚本，script-src 不引入 'unsafe-inline'。
 */

/** app.html 里标记主样式表落点的注释 */
export const BOOT_CSS_MARKER = '<!--boot:css-->';

const STYLESHEET_RE = /[ \t]*<link\s[^>]*rel="stylesheet"[^>]*href="\/assets\/[^"]+\.css"[^>]*>\r?\n?/g;

/** 把 <head> 中构建产出的主样式表挪到标记处；没有标记的页面（about.html）原样返回 */
export function moveStylesheetAfterShell(html: string): string {
  if (!html.includes(BOOT_CSS_MARKER)) return html;
  const links = html.match(STYLESHEET_RE) ?? [];
  if (links.length === 0) throw new Error('[boot-shell] app.html 中找不到主样式表，无法移到骨架之后');
  // 用同样的 crossorigin 提前请求主样式，仍在骨架之后应用，首访弱网不必等整页解析完。
  const hints = links.map(l => l.trim().replace('rel="stylesheet"', 'rel="preload" as="style"')).join('\n');
  return html
    .replace(STYLESHEET_RE, '')
    .replace(/<meta charset="UTF-8">/i, tag => tag + '\n' + hints)
    .replace(BOOT_CSS_MARKER, () => links.map((l) => l.trim()).join('\n'));
}

/**
 * 页面内可执行内联脚本的 CSP 源（`'sha256-…'`）。
 * 浏览器在解析时已把 CRLF 归一成 LF，再对脚本文本算哈希；这里同样归一，否则 Windows 检出的
 * 文件算出的哈希对不上，脚本会被静默拦截。
 */
export function inlineScriptHashes(html: string): string[] {
  const out: string[] = [];
  const body = html.replace(/<!--[\s\S]*?-->/g, '');
  for (const m of body.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/g)) {
    const attrs = m[1];
    if (/\ssrc=/.test(attrs)) continue;
    const type = /\stype="([^"]*)"/.exec(attrs)?.[1];
    if (type && type !== 'module' && type !== 'text/javascript') continue; // JSON-LD 等不执行
    const text = m[2].replace(/\r\n?/g, '\n');
    out.push(`'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`);
  }
  return out;
}

/** 给 CSP 的 script-src 追加源；无新增时原样返回 */
export function withScriptSources(csp: string, sources: string[]): string {
  if (sources.length === 0) return csp;
  return csp.replace(/script-src [^;]*/, (d) => `${d} ${sources.join(' ')}`);
}

export function bootShellPlugin(): Plugin {
  return {
    name: 'boot-shell',
    apply: 'build',
    transformIndexHtml: { order: 'post', handler: (html) => moveStylesheetAfterShell(html) },
  };
}
