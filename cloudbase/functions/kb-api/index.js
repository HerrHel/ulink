/**
 * kb-api — 与链开放 API + 远程 MCP（查询；带 kb:write 的令牌可新增）HTTP 云函数
 *
 * 设计：docs/MCP_OPEN_API_DESIGN.md §2；使用说明：docs/OPEN_API.md
 * 逻辑全部在 kb-core.js（真源 cloudbase/_shared/kb-core.ts，scripts/build-fn-assets.mjs 派生，勿手改），
 * 本文件只做 HTTP 收发与数据端口（rdb.rpc）。
 *
 * 路由（网关前缀 /kb-api）：
 *   POST /kb-api/mcp              MCP Streamable HTTP（无状态，只回 JSON）
 *   GET  /kb-api/v1/search?q=…    REST：搜索
 *   GET  /kb-api/v1/bookmarks/:id REST：读书签
 *   GET  /kb-api/v1/groups/:id    REST：读笔记组
 *   GET  /kb-api/v1/items         REST：按分类 / 最近更新浏览
 *   POST /kb-api/v1/bookmarks     REST：新增书签（需 kb:write）
 *   POST /kb-api/v1/bookmarks/:id/notes  REST：追加备注（需 kb:write）
 *   GET  /kb-api/v1/categories    REST：分类与计数
 * 认证：Authorization: Bearer ulk_…（设置页创建的个人访问令牌）。不开 CORS。
 *
 * 内存：scf_bootstrap 收紧 V8 堆与新生代（P0① 实测，§6.1），部署配置 memorySize 256。
 */
const http = require('http')
const { createKbHandler } = require('./kb-core.js')

const ENV_ID = process.env.CLOUDBASE_ENV_ID || ''
const API_KEY = process.env.CLOUDBASE_APIKEY || ''
const BODY_LIMIT = 64 * 1024
const MEM_INDEX_MAX = Number(process.env.KB_MEM_INDEX_MAX || 5000)
const CACHE_DOC_BUDGET = Number(process.env.KB_CACHE_DOC_BUDGET || 20000)

let _db = null
function db() {
  if (_db) return _db
  const cloudbase = require('@cloudbase/node-sdk')
  _db = cloudbase.init({ env: ENV_ID, accessKey: API_KEY }).rdb()
  return _db
}

/** 调 RPC：出错一律抛出，由核心按 fail-closed 处理 */
async function rpc(name, params) {
  const r = await db().rpc(name, params)
  if (r && r.error) throw new Error(`${name}: ${r.error.message || r.error.code || 'rpc_error'}`)
  return r ? r.data : null
}

const port = {
  resolveToken: (hash) => rpc('api_resolve_token', { p_hash: hash }),
  consume: (uid, tokenId) => rpc('consume_api_access', { p_uid: uid, p_token_id: tokenId }),
  stats: (uid) => rpc('api_kb_stats', { p_uid: uid }),
  corpus: (uid, max) => rpc('api_kb_corpus', { p_uid: uid, p_max: max }),
  keywordSearch: (uid, q, limit) => rpc('api_kb_keyword_search', { p_uid: uid, p_q: q, p_limit: limit }),
  get: (uid, kind, id) => rpc('api_kb_detail', { p_uid: uid, p_kind: kind, p_id: id }),
  addBookmark: (uid, tokenId, b) => rpc('api_kb_add_bookmark', {
    p_uid: uid, p_token_id: tokenId, p_url: b.url, p_title: b.title, p_notes: b.notes, p_category_id: b.categoryId,
  }),
  appendNote: (uid, tokenId, id, text) => rpc('api_kb_append_note', { p_uid: uid, p_token_id: tokenId, p_id: id, p_text: text }),
  categories: uid => rpc('api_kb_categories', { p_uid: uid }),
}

// 实例级单例：索引缓存跨请求复用（同一实例内）
const handler = createKbHandler({
  port,
  memIndexMax: MEM_INDEX_MAX,
  cacheDocBudget: CACHE_DOC_BUDGET,
  log: (m) => console.log(m),
})

/**
 * 读请求体。超限时不立刻断开连接（那样客户端只看到连接被重置），而是丢弃余下数据、
 * 读完后以 413 拒绝，让调用方拿到明确的错误。
 */
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0
    let tooLarge = false
    const chunks = []
    req.on('data', (c) => {
      size += c.length
      if (size > BODY_LIMIT) { tooLarge = true; chunks.length = 0; return }
      if (!tooLarge) chunks.push(c)
    })
    req.on('end', () => {
      if (tooLarge) reject(Object.assign(new Error('too_large'), { code: 413 }))
      else resolve(Buffer.concat(chunks).toString('utf8'))
    })
    req.on('error', reject)
  })
}

function send(res, status, headers, body) {
  const payload = body == null ? '' : JSON.stringify(body)
  res.writeHead(status, { ...headers, ...(payload ? { 'Content-Length': Buffer.byteLength(payload) } : {}) })
  res.end(payload)
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', 'http://localhost')
    let body = null
    if (req.method === 'POST') {
      const raw = await readBody(req)
      try {
        body = raw ? JSON.parse(raw) : null
      } catch {
        send(res, 400, { 'Content-Type': 'application/json; charset=utf-8' }, { jsonrpc: '2.0', id: null, error: { code: -32700, message: '无法解析的 JSON' } })
        return
      }
    }
    const out = await handler.handle({
      method: req.method || 'GET',
      path: url.pathname,
      query: Object.fromEntries(url.searchParams.entries()),
      headers: req.headers,
      body,
    })
    send(res, out.status, out.headers, out.body)
  } catch (e) {
    if (e && e.code === 413) { send(res, 413, { 'Content-Type': 'application/json; charset=utf-8' }, { error: 'too_large' }); return }
    console.error('[kb-api] unhandled:', e && e.name)
    send(res, 500, { 'Content-Type': 'application/json; charset=utf-8' }, { error: 'internal' })
  }
})

server.listen(9000, () => console.log('[kb-api] listening on 9000'))
