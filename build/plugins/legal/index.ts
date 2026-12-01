import type { Plugin } from 'vite';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ensureMarked,
  LEGAL_DOC_SEQUENCE,
  parseLegalDoc,
  renderLegalDocHtml,
  renderLegalIndexHtml,
  slugFromFileName,
} from './renderer';

/**
 * 法律文档供给：把 docs/legal/*.md 渲染成**带样式的静态页面**并发布
 *
 * 为什么需要：协议、隐私政策、退款政策必须能被用户**直接访问到完整正文**
 * （登录/注册页的入口通常只放链接，监管核查时要求可打开阅读）。
 *
 * 历史问题（2026-10-27 修复）：此前直接把 .md 以 `text/markdown` 抛出，
 * 用户点开看到的是 `## 一、…`、`|---|` 这样未渲染的裸 Markdown（截图实证），
 * 排版完全不可读。现在由 `./renderer.ts`（与 `src/lib/legal/renderLegalDoc.ts` 逐字等价的构建期副本）渲染为
 * 自包含 HTML（内联 CSS、零 JS），单一真源仍在 docs/legal/，本插件只做供给。
 *
 * 发布产物（多路径并存，保证任何静态托管的裸路径都能命中）：
 * - `legal/<slug>.html`   ← 站内链接使用（显式后缀，不依赖托管的 pretty URL）
 * - `legal/<slug>/index.html` ← `/legal/<slug>` 与 `/legal/<slug>/` 也能打开
 * - `legal/index.html`    ← 索引页
 * - `legal/<slug>.md`     ← 原始 Markdown 保留（便于归档/核查取证，不再对外链接）
 */
export function legalDocsPlugin(opts: { /** docs/legal 的绝对路径（由 vite.config.ts 以配置文件为基准解析后传入） */ dir: string }): Plugin {
  const dir = opts.dir;

  const read = (name: string) => {
    const file = resolve(dir, name);
    // 目录穿越防护：只允许 docs/legal 下的 .md
    if (!file.startsWith(dir) || !name.endsWith('.md')) return null;
    try {
      return readFileSync(file, 'utf8');
    } catch {
      return null;
    }
  };

  const isPublicLegalDoc = (fileName: string) => {
    if (!fileName.endsWith('.md')) return false;
    if (fileName.startsWith('.') || fileName.startsWith('_')) return false;
    if (fileName === 'PENDING.md' || /^PENDING/i.test(fileName)) return false;
    if (/^CHANGELOG/i.test(fileName)) return false;
    return true;
  };

  const list = () => {
    try {
      // 仅公开发布正式对外协议，严格排除内部待办（PENDING.md）与内部修订复核记录（CHANGELOG-*.md）
      return readdirSync(dir).filter(isPublicLegalDoc);
    } catch {
      return [] as string[];
    }
  };

  /** 全部对外文档，按 LEGAL_DOC_SEQUENCE 排序（其余文档排在后面按文件名） */
  const parseAll = () =>
    list()
      .map((f) => ({ file: f, md: read(f) }))
      .filter((x): x is { file: string; md: string } => x.md !== null)
      .map(({ file, md }) => parseLegalDoc(md, slugFromFileName(file)))
      .sort((a, b) => {
        const ia = LEGAL_DOC_SEQUENCE.indexOf(a.slug as (typeof LEGAL_DOC_SEQUENCE)[number]);
        const ib = LEGAL_DOC_SEQUENCE.indexOf(b.slug as (typeof LEGAL_DOC_SEQUENCE)[number]);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.slug.localeCompare(b.slug);
      });

  /** dev / preview 共用的路由：/legal/ 索引、/legal/<slug>[.html|/]、/legal/<name>.md 原文 */
  const middleware = (
    req: { url?: string },
    res: { setHeader: (k: string, v: string) => void; end: (b: string) => void },
    next: () => void,
  ) => {
    const path = (req.url || '').split('?')[0].split('#')[0];

    // 2026-11-09：原始 Markdown 含内部法务批注（internal:start / 发布前检查），
    // 此前构建期直接 emit 到 /legal/<slug>.md 导致线上公开可下载。取证改走 git 历史，
    // dev/preview 也不再提供原文。
    const mdMatch = /^\/legal\/([\w.-]+\.md)$/.exec(path);
    if (mdMatch) return next();

    if (path === '/legal' || path === '/legal/' || path === '/legal/index.html') {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(renderLegalIndexHtml(parseAll()));
      return;
    }

    // /legal/<slug> | /legal/<slug>/ | /legal/<slug>.html
    const pageMatch = /^\/legal\/([\w-]+?)(?:\.html)?\/?$/.exec(path);
    if (pageMatch) {
      const slug = pageMatch[1];
      if (!isPublicLegalDoc(`${slug}.md`)) return next();
      const md = read(`${slug}.md`);
      if (md === null) return next();
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache');
      res.end(renderLegalDocHtml(parseLegalDoc(md, pageMatch[1])));
      return;
    }

    next();
  };

  return {
    name: 'ulink-legal-docs',
    async configureServer(server) {
      await ensureMarked();
      server.middlewares.use(middleware as never);
    },
    async configurePreviewServer(server) {
      await ensureMarked();
      server.middlewares.use(middleware as never);
    },
    async generateBundle() {
      await ensureMarked();
      const docs = parseAll();
      for (const doc of docs) {
        const html = renderLegalDocHtml(doc);
        this.emitFile({ type: 'asset', fileName: `legal/${doc.slug}.html`, source: html });
        // 目录形态兜底：某些托管不做扩展名省略，直接按目录默认文档命中
        this.emitFile({ type: 'asset', fileName: `legal/${doc.slug}/index.html`, source: html });
      }
      this.emitFile({ type: 'asset', fileName: 'legal/index.html', source: renderLegalIndexHtml(docs) });
    },
  };
}
