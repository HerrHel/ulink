import type { Plugin } from 'vite';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';



/**
 * 本地开发与预览环境网页元数据提取中间件：
 * 突破浏览器跨域限制，在 Vite 服务端直接 fetch 目标网页并提取真实 Title / Description，
 * 保持 dev / preview 与 Cloudflare Pages 边缘端点（functions/api/extract-metadata.ts）一致。
 */
export function metadataExtractorPlugin(): Plugin {
  const decodeHtml = (str: string) => {
    if (!str) return '';
    return str
      .replace(/&amp;/g, '&')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/&apos;/g, "'")
      .replace(/&nbsp;/g, ' ')
      .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
      .replace(/&#x([0-9a-fA-F]+);/g, (_, h) => String.fromCharCode(parseInt(h, 16)))
      .trim();
  };

  const decodeHtmlBuffer = (buffer: ArrayBuffer, contentTypeHeader = ''): string => {
    const headerMatch = contentTypeHeader.match(/charset=([a-zA-Z0-9_-]+)/i);
    let charset = headerMatch ? headerMatch[1].toLowerCase() : '';

    const previewSlice = new Uint8Array(buffer.slice(0, 2048));
    let previewStr = '';
    for (let i = 0; i < previewSlice.length; i++) {
      const b = previewSlice[i];
      previewStr += b < 128 ? String.fromCharCode(b) : ' ';
    }

    if (!charset) {
      const metaCharsetMatch =
        previewStr.match(/<meta[^>]+charset=["']?([a-zA-Z0-9_-]+)/i) ||
        previewStr.match(/<meta[^>]+content=["'][^"']*charset=([a-zA-Z0-9_-]+)/i);
      if (metaCharsetMatch) {
        charset = metaCharsetMatch[1].toLowerCase();
      }
    }

    if (charset.includes('gb')) {
      charset = 'gbk';
    } else if (charset.includes('big5')) {
      charset = 'big5';
    } else if (charset.includes('utf-8') || charset.includes('utf8')) {
      charset = 'utf-8';
    }

    try {
      if (charset && charset !== 'utf-8') {
        return new TextDecoder(charset).decode(buffer);
      }
    } catch {}

    const utf8Decoder = new TextDecoder('utf-8', { fatal: false });
    const utf8Str = utf8Decoder.decode(buffer);
    const errorCount = (utf8Str.match(/\uFFFD/g) || []).length;
    if (errorCount > 3) {
      try {
        const gbkStr = new TextDecoder('gbk').decode(buffer);
        if ((gbkStr.match(/\uFFFD/g) || []).length < errorCount) {
          return gbkStr;
        }
      } catch {}
    }
    return utf8Str;
  };

  const handler = async (req: any, res: any, next: any) => {
    const urlPath = (req.url || '').split('?')[0];

    if (urlPath === '/api/ai-candidates') {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type',
        });
        return res.end();
      }

      let rawBody = '';
      req.on('data', (chunk: any) => { rawBody += chunk.toString(); });
      req.on('end', async () => {
        try {
          const body = JSON.parse(rawBody || '{}');
          const { type, query, targetUrl, targetTitle } = body;

          let llmKey = process.env.LLM_API_KEY || process.env.MIMO_API_KEY || '';
          if (!llmKey) {
            try {
              const rawEnv = readFileSync(resolve(process.cwd(), '.env.local'), 'utf8');
              const m = rawEnv.match(/(?:LLM|MIMO)_API_KEY=([^\r\n]+)/);
              if (m) llmKey = m[1].trim();
            } catch {}
          }

          if (!llmKey) {
            res.writeHead(503, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ success: false, error: 'llm_key_not_configured' }));
          }

          let prompt = '';
          if (type === 'similar') {
            const site = targetTitle ? `${targetTitle} (${targetUrl || ''})` : (targetUrl || '该网站');
            prompt = `你是一个资深互联网工具与高价值软件挖掘专家。\n用户正在寻找与网站【${site}】功能相近、定位相似的优秀同类平台、优质竞品或开源平替工具。\n\n请推荐 3-5 个真实存在、当前知名且正常运行的顶级公网网站。\n要求：\n1. 网站网址必须真实有效（如官方首页地址），严禁捏造或拼接不存在的网址。\n2. 包含高质量同类工具、开源平替、轻量级替代或国内直连产品。\n3. 严禁包含任何 Emoji 表情符号。\n4. 输出合法的 JSON 数组，格式如下：\n[\n  {\n    "title": "工具名称",\n    "url": "https://...",\n    "notes": "20-50字核心功能与特色说明",\n    "tag": "开源免费/轻量易用/专业首选/国内直连 等简短标签",\n    "highlight": "一句话推荐理由"\n  }\n]\n直接输出 JSON，不要任何 Markdown 标记或多余文字。`;
          } else {
            const q = (query || '').trim();
            if (!q) {
              res.writeHead(400, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
              return res.end(JSON.stringify({ success: false, error: 'empty_query' }));
            }
            prompt = `你是一个资深互联网工具与高价值软件挖掘专家。\n用户正在寻找满足特定需求的真实优质网站或在线工具。\n用户需求/意图："${q}"\n\n请推荐 3-5 个真实存在、当前知名且正常运行的顶级公网网站。\n要求：\n1. 网站网址必须真实有效（如官方首页地址），严禁捏造或胡乱拼接不存在的网址。\n2. 针对用户具体意图，精准给出具有代表性的实用工具。\n3. 严禁包含任何 Emoji 表情符号。\n4. 输出合法的 JSON 数组，格式如下：\n[\n  {\n    "title": "工具名称",\n    "url": "https://...",\n    "notes": "20-50字核心功能与特色说明",\n    "tag": "开源免费/轻量易用/专业首选/国内直连 等简短标签",\n    "highlight": "一句话推荐理由"\n  }\n]\n直接输出 JSON，不要任何 Markdown 标记或多余文字。`;
          }

          const llmRes = await fetch('https://api.xiaomimimo.com/v1/chat/completions', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `Bearer ${llmKey}`,
            },
            body: JSON.stringify({
              model: 'mimo-v2.6-flash',
              messages: [{ role: 'user', content: prompt }],
              temperature: 0.2,
              max_tokens: 1000,
            }),
            signal: AbortSignal.timeout(15000),
          });

          if (!llmRes.ok) {
            res.writeHead(502, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ success: false, error: 'upstream_failed' }));
          }

          const mData = await llmRes.json() as any;
          const mRaw = mData.choices?.[0]?.message?.content?.trim() || '';
          const mJson = mRaw.replace(/^```json\s*/i, '').replace(/^```\s*/i, '').replace(/```$/i, '').trim();
          const items = JSON.parse(mJson);

          if (Array.isArray(items) && items.length > 0) {
            const validItems = items.filter(
              (it: any) => it && typeof it.title === 'string' && typeof it.url === 'string' && it.url.startsWith('http')
            );
            res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
            return res.end(JSON.stringify({ success: true, items: validItems }));
          }

          res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' });
          return res.end(JSON.stringify({ success: false, error: 'empty_result' }));
        } catch (err: any) {
          res.writeHead(500, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          return res.end(JSON.stringify({ success: false, error: err?.message || 'internal_error' }));
        }
      });
      return;
    }

    if (urlPath !== '/api/extract-metadata') return next();

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      return res.end();
    }

    const onBodyReady = async (rawBody: string) => {
      let targetUrl = '';
      let availableAttributes: Array<{ id: string; name: string }> = [];
      let availableCategories: Array<{ id: string; name: string }> = [];
      try {
        if (req.method === 'POST') {
          const parsed = JSON.parse(rawBody || '{}');
          targetUrl = parsed.url || '';
          if (Array.isArray(parsed.availableAttributes)) {
            availableAttributes = parsed.availableAttributes;
          }
          if (Array.isArray(parsed.availableCategories)) {
            availableCategories = parsed.availableCategories;
          }
        } else {
          const u = new URL(req.url!, 'http://localhost');
          targetUrl = u.searchParams.get('url') || '';
        }
      } catch {
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'invalid_json' }));
        }
        return;
      }

      const clean = (targetUrl || '').trim();
      if (!clean || !/^https?:\/\//i.test(clean)) {
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: 'invalid_url' }));
        }
        return;
      }

      try {
        const u = new URL(clean);
        const h = u.hostname.toLowerCase();
        if (h === 'localhost' || h === '127.0.0.1' || /^192\.168\./.test(h) || /^10\./.test(h)) {
          res.writeHead(400, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ success: false, error: 'private_ip_forbidden' }));
        }
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ success: false, error: 'invalid_url_format' }));
      }

      let title = '';
      let description = '';
      let llmSuggestedCatId: string | undefined = undefined;
      let llmSuggestedAttrs: string[] = [];
      try {
        const tryFetch = async (target: string) => {
          return await fetch(target, {
            headers: {
              'User-Agent':
                'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
              Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
            },
            signal: AbortSignal.timeout(4000),
            redirect: 'follow',
          });
        };

        let upstream: Response | null = null;
        try {
          upstream = await tryFetch(clean);
        } catch {
          try {
            const parsed = new URL(clean);
            if (!parsed.hostname.startsWith('www.') && parsed.hostname.split('.').length === 2) {
              parsed.hostname = 'www.' + parsed.hostname;
              upstream = await tryFetch(parsed.href);
            }
          } catch {}
        }

        try {
          const contentType = upstream ? upstream.headers.get('content-type') || '' : '';
          if (upstream && upstream.ok && (contentType.includes('text/html') || contentType.includes('application/xhtml+xml') || !contentType)) {
            const buf = await upstream.arrayBuffer();
            const html = decodeHtmlBuffer(buf, contentType);
            const headSlice = html.slice(0, 150000);

            const ogTitleMatch =
              headSlice.match(/<meta[^>]*property=["']og:title["'][^>]*content=["']([^"']+)["']/i) ||
              headSlice.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:title["']/i);
            const tagTitleMatch = headSlice.match(/<title[^>]*>([^<]+)<\/title>/i);
            if (ogTitleMatch && ogTitleMatch[1].trim()) title = decodeHtml(ogTitleMatch[1]);
            else if (tagTitleMatch && tagTitleMatch[1].trim()) title = decodeHtml(tagTitleMatch[1]);

            const descMatch =
              headSlice.match(/<meta[^>]*name=["']description["'][^>]*content=["']([^"']+)["']/i) ||
              headSlice.match(/<meta[^>]*content=["']([^"']+)["'][^>]*name=["']description["']/i) ||
              headSlice.match(/<meta[^>]*property=["']og:description["'][^>]*content=["']([^"']+)["']/i) ||
              headSlice.match(/<meta[^>]*content=["']([^"']+)["'][^>]*property=["']og:description["']/i);
            if (descMatch && descMatch[1].trim()) description = decodeHtml(descMatch[1]);
          }
        } catch {}

        if (!title && upstream && upstream.ok) {
          const readerTargets = [clean];
          try {
            const parsed = new URL(clean);
            if (!parsed.hostname.startsWith('www.') && parsed.hostname.split('.').length === 2) {
              readerTargets.push(`https://www.${parsed.hostname}${parsed.pathname}${parsed.search}`);
            }
          } catch {}

          for (const jt of readerTargets) {
            try {
              const readerRes = await fetch(`https://r.jina.ai/${jt}`, {
                headers: { Accept: 'text/plain' },
                signal: AbortSignal.timeout(6000),
              });
              if (readerRes.ok) {
                const text = await readerRes.text();
                const tm = text.match(/^Title:\s*(.+)$/im);
                const dm = text.match(/^Description:\s*(.+)$/im);
                if (tm && tm[1].trim()) title = decodeHtml(tm[1].trim());
                if (dm && dm[1].trim()) description = decodeHtml(dm[1].trim());
                else if (!description) {
                  const bodyClean = text
                    .replace(/^Title:.*$/im, '')
                    .replace(/^URL Source:.*$/im, '')
                    .replace(/^Markdown Content:.*$/im, '')
                    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
                    .replace(/[#*`_~>-]+/g, ' ')
                    .replace(/\s+/g, ' ')
                    .trim();
                  if (bodyClean.length > 10) description = bodyClean.slice(0, 160);
                }
                if (title) break;
              }
            } catch {}
          }
        }

        
        // 3. 终极真智能提炼：调用大模型（LLM），将抓取到的原始网页标题与描述深度提炼为
        // 真正的「网站名称」与精炼「备注」（去除SEO关键词堆砌、口号与域名后缀，概括核心业务用途）
        let llmKey = process.env.LLM_API_KEY || process.env.MIMO_API_KEY || '';
        if (!llmKey) {
          try {
            const rawEnv = readFileSync(resolve(process.cwd(), '.env.local'), 'utf8');
            const m = rawEnv.match(/(?:LLM|MIMO)_API_KEY=([^\r\n]+)/);
            if (m) llmKey = m[1].trim();
          } catch {}
        }

        if (llmKey) {
          try {
            const attrClause = availableAttributes.length > 0
              ? `\n可选属性标签（严格从以下标签中挑选0-3个最匹配的ID数组，没有则填[]）：\n${JSON.stringify(availableAttributes.map(a => ({ id: a.id, name: a.name })))}`
              : '';
            const catClause = availableCategories.length > 0
              ? `\n可选分类列表（严格从以下分类列表中挑选最匹配的一个分类ID，没有把握填null）：\n${JSON.stringify(availableCategories.map(c => ({ id: c.id, name: c.name })))}`
              : '';

            const llmPrompt = `你是一个专业的浏览器书签管理器 AI 整理助手。
用户正在收藏网页：${clean}
${title ? `从该网页抓取到的原始标题：${title}` : ''}
${description ? `从该网页抓取到的原始描述：${description}` : ''}
${attrClause}${catClause}

请根据网址及以上原始信息，为用户智能提炼最地道、规范的书签元数据：
1. "title": 真正的“网站名称”（简洁、地道、纯粹的品牌或产品名，如“4399小游戏”、“GitHub”、“哔哩哔哩”。绝对不要带SEO关键词堆砌、网站后缀、二级域名、营销口号或冗长描述，控制在2-15字内）
2. "description": 真正的“备注”（用一句话精炼概括该网站是什么、核心功能或用途，文雅通顺，20-60字。严禁堆砌游戏名、商品列表或SEO关键词，不要简单复读标题）
3. "suggestedCategoryId": 从可选分类列表中选中的最匹配分类ID（若无可填null）
4. "suggestedAttrIds": 从可选属性标签中挑选0-3个最匹配的ID数组
5. 严禁任何 Emoji 表情符号，输出典雅清晰的纯中文/英文文字。

直接输出合法的JSON，不要任何Markdown或多余文本：
{"title": "站点名称", "description": "一句话精炼简介", "suggestedCategoryId": "分类ID或null", "suggestedAttrIds": []}`;

            const llmRes = await fetch('https://api.xiaomimimo.com/v1/chat/completions', {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                Authorization: `Bearer ${llmKey}`,
              },
              body: JSON.stringify({
                model: 'mimo-v2.6-flash',
                messages: [{ role: 'user', content: llmPrompt }],
                temperature: 0.1,
                max_tokens: 300,
              }),
              signal: AbortSignal.timeout(10000),
            });

            if (llmRes.ok) {
              const mData = await llmRes.json();
              const mRaw = mData.choices?.[0]?.message?.content?.trim() || '';
              const mJson = mRaw.replace(/^\`\`\`json\s*/i, '').replace(/^\`\`\`\s*/i, '').replace(/\`\`\`$/i, '').trim();
              const parsed = JSON.parse(mJson);
              if (parsed && parsed.title) {
                title = parsed.title;
                if (parsed.description) description = parsed.description;
                if (parsed.suggestedCategoryId && typeof parsed.suggestedCategoryId === 'string' && parsed.suggestedCategoryId !== 'null') {
                  llmSuggestedCatId = parsed.suggestedCategoryId;
                }
                if (Array.isArray(parsed.suggestedAttrIds)) {
                  llmSuggestedAttrs = parsed.suggestedAttrIds.filter((id: any) => typeof id === 'string');
                }
              }
            }
          } catch {}
        }

        const stripEmojis = (s: string) =>
          s.replace(/[\u{1F300}-\u{1F9FF}\u{2600}-\u{26FF}\u{2700}-\u{27BF}\u{1F1E6}-\u{1F1FF}\u{1F600}-\u{1F64F}\u{1F680}-\u{1F6FF}\u{1F900}-\u{1F9FF}\u{1FA70}-\u{1FAFF}]/gu, '').trim();

        title = stripEmojis(title);
        description = stripEmojis(description);

        if (res.headersSent || res.writableEnded) return;
        res.writeHead(200, {
          'Content-Type': 'application/json; charset=utf-8',
          'Access-Control-Allow-Origin': '*',
        });
        res.end(
          JSON.stringify({
            success: Boolean(title || description),
            title: title || undefined,
            description: description || undefined,
            categoryId: llmSuggestedCatId || undefined,
            suggestedAttrIds: llmSuggestedAttrs.length > 0 ? llmSuggestedAttrs : undefined,
            url: clean,
          }),
        );
      } catch (err: any) {
        console.error('[DEBUG metadataExtractor] processRequest error:', err);
        if (!res.headersSent && !res.writableEnded) {
          res.writeHead(502, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ success: false, error: err?.message || 'fetch_error' }));
        }
      }
    };

    if (req.method === 'GET') {
      onBodyReady('');
    } else if (req.readableEnded) {
      onBodyReady('');
    } else {
      let body = '';
      req.on('data', (chunk: Buffer | string) => {
        body += chunk;
        if (body.length > 50000) req.destroy();
      });
      req.on('end', () => onBodyReady(body));
    }
  };

  return {
    name: 'ulink-metadata-extractor',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
}
