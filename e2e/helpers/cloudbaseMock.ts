import { createHash } from 'node:crypto'
/**
 * CloudBase 网关内存后端（E2E 专用，仅生产构建 / CloudBase 形态）。
 *
 * 线上同步走 CloudBase rdb（PostgREST 风格 HTTP：GET 过滤分页、POST upsert、HEAD 计数、
 * PATCH / DELETE 按过滤条件），此前 E2E 只有 Supabase 形态的同步 mock，线上实际链路零覆盖。
 *
 * 这里在 Node 侧维护一份「云端数据库」，多个浏览器上下文（= 多台设备）共用同一实例，
 * 从而能端到端验证：A 设备写入 → 云端 → B 设备拉取。
 *
 * 忠实复刻服务端约束（cloudbase/migrations 032 / 035）：
 *  - 硬删除写入墓地表 deleted_item_graveyard；
 *  - 墓地中已存在的 (user_id, 表, id) 不允许再 INSERT（防删除复活）；
 *  - UPDATE 不能用不更新的时间戳把软删行复活。
 * 鉴权只模拟登录响应，不校验 RLS；支持多账号（按登录邮箱发 token，/user/me 按 token 认人），
 * 供跨账号隔离用例断言「哪个 user_id 的行被推上了云端」。
 */
import { expect, type BrowserContext, type Page, type Route } from '@playwright/test'

export type Row = Record<string, unknown>

export interface CbUser {
  sub: string
  email: string
}

export const CB_USER: CbUser = { sub: 'sync-e2e-uid', email: 'sync-e2e@example.com' }

/** 参与同步的业务表（与 src/composables/domain/syncMappingTables.ts 一致） */
const SYNC_TABLES = new Set(['bookmarks', 'sibling_groups', 'categories', 'custom_attributes'])

export interface CbRequestLog {
  /** 发起请求的设备标签（attachCloudBase 传入） */
  device: string
  method: string
  table: string
  query: string
}

export interface CbBackend {
  /** 默认账号（row / seed / live 的作用对象） */
  user: CbUser
  /** 可登录的全部账号（含默认账号） */
  users: CbUser[]
  /** 某账号云端某表未软删的行 */
  liveFor(table: string, sub: string): Row[]
  /** 表名 → (user_id|id) → 行 */
  tables: Map<string, Map<string, Row>>
  /** 墓地：user_id|table|id */
  graveyard: Set<string>
  requests: CbRequestLog[]
  /** 置 true 时所有 rdb 请求返回 503（模拟云端故障） */
  down: boolean
  /** 账号资料（昵称 / 头像），按 sub 存；多台设备共享 */
  profiles: Map<string, { name?: string; picture?: string }>
  /** 已注销账号的 sub：云端不再接受它的写入（复刻 aa_reject_closed_account） */
  closed: Set<string>
  /** 登录中的设备：sub → 设备编号 → 设备信息（平台 /user/authorized/devices） */
  devices: Map<string, Map<string, Row>>
  /** 「清除那台设备的书签」标记：`sub|设备编号` → 写入时间（迁移 20270102000006） */
  wipes: Map<string, number>
  /** 读某表某 id 的当前行（不存在返回 undefined） */
  row(table: string, id: string): Row | undefined
  /** 直接写入云端行（模拟「另一台设备早已同步上来的数据」） */
  seed(table: string, row: Row): void
  /** 云端某表未软删的行 */
  live(table: string): Row[]
  /** 云端全部表（含 data_history 等附属表、墓地）序列化文本：用于断言敏感明文从未上云 */
  dump(): string
}

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-headers': '*',
  'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,HEAD,OPTIONS',
  'access-control-expose-headers': 'content-range, content-location, location',
}

/** 线上 updated_at 由默认值 / 触发器在每次写入时盖服务器时间，客户端按它增量拉取 */
const stamp = () => ({ updated_at: new Date().toISOString() })

const key = (userId: unknown, id: unknown) => `${String(userId)}|${String(id)}`

export function createCloudBaseBackend(user: CbUser = CB_USER, extraUsers: CbUser[] = []): CbBackend {
  const tables = new Map<string, Map<string, Row>>()
  const graveyard = new Set<string>()
  const t = (name: string) => {
    let m = tables.get(name)
    if (!m) tables.set(name, (m = new Map()))
    return m
  }
  return {
    user,
    users: [user, ...extraUsers],
    liveFor: (table, sub) => [...t(table).values()].filter((r) => r.user_id === sub && r.deleted_at == null),
    tables,
    graveyard,
    requests: [],
    down: false,
    profiles: new Map(),
    closed: new Set(),
    devices: new Map(),
    wipes: new Map(),
    row: (table, id) => t(table).get(key(user.sub, id)),
    seed(table, row) {
      t(table).set(key(row.user_id ?? user.sub, row.id), { user_id: user.sub, deleted_at: null, ...stamp(), ...row })
    },
    live: (table) => [...t(table).values()].filter((r) => r.user_id === user.sub && r.deleted_at == null),
    dump: () => JSON.stringify({
      tables: Object.fromEntries([...tables].map(([name, m]) => [name, [...m.values()]])),
      graveyard: [...graveyard],
    }),
  }
}

/** 云端书签行（列名与 syncMapping 推送时一致） */
export function bookmarkRow(id: string, title: string, url: string, updatedAt = Date.now()): Row {
  return {
    id,
    user_id: CB_USER.sub,
    title,
    url,
    username: '',
    password: '',
    notes: '',
    icon: '',
    category_id: 'uncategorized',
    parent_id: null,
    order: 0,
    use_count: 0,
    attributes: {},
    created_at_num: updatedAt,
    updated_at_num: updatedAt,
    pinned_at: null,
    deleted_at: null,
  }
}

// ── PostgREST 查询解析 ───────────────────────────────────────────────

type Filter = (r: Row) => boolean

function coerce(v: string): string | number | boolean | null {
  if (v === 'null') return null
  if (v === 'true') return true
  if (v === 'false') return false
  if (v !== '' && !Number.isNaN(Number(v))) return Number(v)
  return v
}

function cmp(a: unknown, b: unknown): number {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return String(a ?? '').localeCompare(String(b ?? ''))
}

function parseFilter(col: string, expr: string): Filter {
  const neg = expr.startsWith('not.')
  const body = neg ? expr.slice(4) : expr
  const dot = body.indexOf('.')
  const op = body.slice(0, dot)
  const raw = body.slice(dot + 1)
  let f: Filter
  switch (op) {
    case 'eq': f = (r) => String(r[col]) === raw; break
    case 'neq': f = (r) => String(r[col]) !== raw; break
    case 'gt': f = (r) => r[col] != null && cmp(r[col], coerce(raw)) > 0; break
    case 'gte': f = (r) => r[col] != null && cmp(r[col], coerce(raw)) >= 0; break
    case 'lt': f = (r) => r[col] != null && cmp(r[col], coerce(raw)) < 0; break
    case 'lte': f = (r) => r[col] != null && cmp(r[col], coerce(raw)) <= 0; break
    case 'is': f = raw === 'null' ? (r) => r[col] == null : (r) => r[col] === coerce(raw); break
    case 'in': {
      const set = new Set(raw.replace(/^\(|\)$/g, '').split(',').map((s) => s.replace(/^"|"$/g, '')))
      f = (r) => set.has(String(r[col]))
      break
    }
    default:
      throw new Error(`cloudbaseMock: 未支持的过滤操作 ${col}=${expr}`)
  }
  return neg ? (r) => !f(r) : f
}

const RESERVED = new Set(['select', 'order', 'offset', 'limit', 'on_conflict', 'columns'])

function parseQuery(url: URL) {
  const filters: Filter[] = []
  for (const [k, v] of url.searchParams) if (!RESERVED.has(k)) filters.push(parseFilter(k, v))
  const order = (url.searchParams.get('order') || '')
    .split(',')
    .filter(Boolean)
    .map((s) => {
      const [col, dir] = s.split('.')
      return { col, desc: dir === 'desc' }
    })
  const select = url.searchParams.get('select') || '*'
  const offset = Number(url.searchParams.get('offset') || 0)
  const limit = url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : Infinity
  return { filters, order, select, offset, limit }
}

function project(r: Row, select: string): Row {
  if (select === '*') return { ...r }
  const out: Row = {}
  for (const c of select.split(',')) out[c.trim()] = r[c.trim()]
  return out
}

function contentRange(offset: number, n: number, total: number) {
  return n > 0 ? `${offset}-${offset + n - 1}/${total}` : `*/${total}`
}

// ── 路由处理 ────────────────────────────────────────────────────────

function reply(route: Route, status: number, body?: unknown, headers: Record<string, string> = {}) {
  return route.fulfill({
    status,
    headers: { ...CORS, 'content-type': 'application/json', ...headers },
    body: body === undefined ? '' : JSON.stringify(body),
  })
}

function handleRdb(backend: CbBackend, route: Route, table: string, url: URL, device: string) {
  const req = route.request()
  const method = req.method()
  const store = backend.tables.get(table) ?? new Map<string, Row>()
  backend.tables.set(table, store)
  backend.requests.push({ device, method, table, query: url.search })
  const prefer = req.headers()['prefer'] || ''
  const q = parseQuery(url)
  const match = () => [...store.values()].filter((r) => q.filters.every((f) => f(r)))

  if (method === 'GET' || method === 'HEAD') {
    let rows = match()
    if (q.order.length) {
      rows = rows.sort((a, b) => {
        for (const o of q.order) {
          const d = cmp(a[o.col], b[o.col])
          if (d) return o.desc ? -d : d
        }
        return 0
      })
    }
    const total = rows.length
    const page = rows.slice(q.offset, q.offset + q.limit).map((r) => project(r, q.select))
    const headers = { 'content-range': contentRange(q.offset, page.length, total) }
    if (method === 'HEAD') return route.fulfill({ status: 200, headers: { ...CORS, ...headers } })
    return reply(route, 200, page, headers)
  }

  const payload = req.postDataJSON() as Row | Row[] | null
  const representation = prefer.includes('return=representation')

  if (method === 'POST') {
    const rows = Array.isArray(payload) ? payload : payload ? [payload] : []
    const written: Row[] = []
    for (const incoming of rows) {
      if (table === 'user_security') {
        // 每用户一行（主键 user_id）：upsert 按 user_id 合并（master_canary / vault_canary 分列写入）
        const k = String(incoming.user_id)
        const next = { ...(store.get(k) ?? {}), ...incoming }
        store.set(k, next)
        written.push(next)
        continue
      }
      if (!SYNC_TABLES.has(table)) {
        // data_history 等附属表：只记录，不参与同步语义
        store.set(`${store.size}`, { ...incoming, id: incoming.id ?? store.size + 1 })
        written.push(incoming)
        continue
      }
      const k = key(incoming.user_id, incoming.id)
      // 035：墓地中的 id 一律拒绝 INSERT（BEFORE INSERT 返回 NULL → 整行跳过，含 ON CONFLICT 更新）
      if (backend.graveyard.has(`${incoming.user_id}|${table}|${incoming.id}`)) continue
      const old = store.get(k)
      if (old) {
        // 032：不允许用不更新的时间戳把软删行复活
        if (
          incoming.deleted_at == null &&
          old.deleted_at != null &&
          Number(incoming.updated_at_num ?? 0) <= Number(old.updated_at_num ?? 0)
        ) continue
        const next = { ...old, ...incoming, ...stamp() }
        store.set(k, next)
        written.push(next)
      } else {
        const next = { deleted_at: null, ...stamp(), ...incoming }
        store.set(k, next)
        written.push(next)
      }
    }
    return reply(route, 201, representation ? written : undefined)
  }

  if (method === 'PATCH') {
    const patch = (payload ?? {}) as Row
    const rows = match()
    const written: Row[] = []
    for (const old of rows) {
      if (
        patch.deleted_at === null &&
        old.deleted_at != null &&
        Number(patch.updated_at_num ?? 0) <= Number(old.updated_at_num ?? 0)
      ) {
        written.push(old)
        continue
      }
      const next = { ...old, ...patch, ...stamp() }
      store.set(key(old.user_id, old.id), next)
      written.push(next)
    }
    const headers = prefer.includes('count=exact') ? { 'content-range': contentRange(0, written.length, written.length) } : undefined
    return reply(route, representation ? 200 : 204, representation ? written : undefined, headers)
  }

  if (method === 'DELETE') {
    const rows = match()
    for (const r of rows) {
      store.delete(key(r.user_id, r.id))
      // 032 record_permanent_delete：硬删写墓地
      if (SYNC_TABLES.has(table)) backend.graveyard.add(`${r.user_id}|${table}|${r.id}`)
    }
    return reply(route, representation ? 200 : 204, representation ? rows : undefined)
  }

  return reply(route, 405, { message: `cloudbaseMock: 未支持 ${method}` })
}

/** 墓地表是只读视图：由 backend.graveyard 动态生成 */
function graveyardRows(backend: CbBackend): Row[] {
  return [...backend.graveyard].map((g) => {
    const [user_id, table_name, item_id] = g.split('|')
    return { user_id, table_name, item_id }
  })
}

/**
 * 为一个浏览器上下文（= 一台设备）接上共享的云端后端。
 * 用 context.route 而非 page.route：同设备内的页面重载 / 新标签页同样生效。
 */
export async function attachCloudBase(context: BrowserContext, backend: CbBackend, device = 'A') {
  await context.addInitScript(() => {
    localStorage.setItem('lv_setup_done', '1')
    localStorage.setItem('lv_locale', 'zh-CN')
  })
  await context.route((u) => u.hostname.endsWith('tcloudbasegateway.com'), async (route) => {
    const req = route.request()
    if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: CORS })
    const url = new URL(req.url())
    const path = url.pathname

    if (path.endsWith('/auth/v1/signin')) {
      // 多账号：按请求体里出现的邮箱认人，token 里带 sub，后续 /user/me 据此返回对应账号
      const body = req.postData() || ''
      const u = backend.users.find((x) => body.includes(x.email)) ?? backend.user
      const id = req.headers()['x-device-id']
      if (id) {
        const now = new Date().toISOString()
        const mine = backend.devices.get(u.sub) ?? new Map<string, Row>()
        backend.devices.set(u.sub, mine.set(id, { device_id: id, user_agent: req.headers()['user-agent'], created_at: now, updated_at: now }))
      }
      return reply(route, 200, {
        token_type: 'Bearer', access_token: `e2e-at.${u.sub}`, refresh_token: `e2e-rt.${u.sub}`,
        expires_in: 7200, scope: 'user', sub: u.sub,
      })
    }
    if (path.includes('/auth/v1/')) {
      const auth = req.headers()['authorization'] || ''
      const u = backend.users.find((x) => auth.endsWith(`e2e-at.${x.sub}`)) ?? backend.user
      const mine = backend.devices.get(u.sub) ?? new Map<string, Row>()
      const self = req.headers()['x-device-id'] ?? ''
      // 被退出的设备不能续期；手里的访问令牌到期前仍可用，所以别的接口照常回
      if (path.endsWith('/auth/v1/token') && !mine.has(self)) return reply(route, 400, { error: 'invalid_grant', error_description: 'invalid refresh token' })
      if (path.endsWith('/auth/v1/token')) {
        return reply(route, 200, { token_type: 'Bearer', access_token: `e2e-at.${u.sub}`, refresh_token: `e2e-rt.${u.sub}`, expires_in: 7200, scope: 'user', sub: u.sub })
      }
      if (path.endsWith('/auth/v1/revoke')) mine.delete(self)
      if (path.endsWith('/user/authorized/devices')) return reply(route, 200, { data: [...mine.values()] })
      if (path.includes('/user/authorized/devices/')) {
        // 退出不存在的设备同样回 200（线上实测）
        mine.delete(decodeURIComponent(path.split('/').pop()!))
        return reply(route, 200, {})
      }
      if (path.endsWith('/user/basic/edit')) {
        const b = req.postDataJSON() as { nickname?: string; avatar_url?: string }
        const p = { ...backend.profiles.get(u.sub) }
        if (b.nickname !== undefined) p.name = b.nickname
        if (b.avatar_url !== undefined) p.picture = b.avatar_url
        backend.profiles.set(u.sub, p)
        return reply(route, 200, {})
      }
      if (path.includes('/user/me')) {
        return reply(route, 200, { sub: u.sub, email: u.email, name: u.email.split('@')[0], groups: [], created_at: new Date().toISOString(), ...backend.profiles.get(u.sub) })
      }
      return reply(route, 200, {})
    }

    const m = path.match(/\/rdb\/rest\/(.+)$/)
    if (!m) return reply(route, 404, { message: 'cloudbaseMock: 未知路径 ' + path })
    if (backend.down) return reply(route, 503, { message: 'service unavailable', code: 'E2E_DOWN' })

    const target = decodeURIComponent(m[1])
    if (target.startsWith('rpc/')) {
      const fn = target.slice(4)
      const auth = req.headers()['authorization'] || ''
      const caller = backend.users.find((x) => auth.endsWith(`e2e-at.${x.sub}`)) ?? backend.user
      const callerUid = caller.sub
      if (fn === 'sync_delta_v1') {
        const { p_since, p_known } = req.postDataJSON()
        const since = p_since === '-infinity' ? 0 : Date.parse(p_since)
        backend.requests.push({ device, method: 'POST', table: fn, query: since ? 'updated_at=gt.' + p_since : '' })
        const batch: Record<string, unknown> = { owner: callerUid }
        for (const table of ['categories', 'bookmarks', 'sibling_groups', 'custom_attributes']) {
          const rows = [...(backend.tables.get(table)?.values() ?? [])]
            .filter(row => row.user_id === callerUid && Date.parse(String(row.updated_at)) > since)
          batch[table] = rows.length > 64 || Buffer.byteLength(JSON.stringify(rows)) > 65536 ? null : rows
        }
        const tag = createHash('sha256').update(JSON.stringify(batch)).digest('hex')
        return reply(route, 200, tag === p_known ? { owner: callerUid, unchanged: tag } : { ...batch, tag })
      }
      if (fn.startsWith('vault_')) {
        const params = req.postDataJSON()
        const store = backend.tables.get('vault_items') ?? new Map<string, Row>()
        backend.tables.set('vault_items', store)
        const epoch = '01234567-1234-4321-abcd-000000000001'
        const version = Number(backend.tables.get('vault_sync')?.get(epoch)?.version ?? 0)
        if (fn === 'vault_enable') return reply(route, 200, { epoch })
        if (fn === 'vault_pull') return reply(route, 200, { version, writable: true, items: [...store.values()]
          .filter(r => Number(r.version) > params.p_since && (!params.p_cursor || String(r.id) > params.p_cursor))
          .sort((a,b) => String(a.id).localeCompare(String(b.id))).slice(0,64) })
        if (fn === 'vault_put') {
          if (params.p_version !== version) return reply(route, 200, { error: 'conflict' })
          for (const item of params.p_items) store.set(item.id, { ...item, rev: item.base_rev + 1, version: version + 1 })
          backend.tables.set('vault_sync', new Map([[epoch, { version: version + 1 }]]))
          return reply(route, 200, { version: version + 1 })
        }
      }
      // 旧历史补加密（20261229000001_seal_history.sql）
      if (fn === 'my_plain_history' || fn === 'seal_my_history') {
        const params = req.postDataJSON()
        const plain = (v: unknown) => typeof v === 'string' && v && v.split('.').length !== 3 ? v : null
        const mine = [...(backend.tables.get('data_history')?.values() ?? [])].filter((r) => r.user_id === callerUid && r.item_type === 'bookmark')
        if (fn === 'my_plain_history') {
          return reply(route, 200, mine.map((r) => {
            const d = r.data as Row
            return { id: Number(r.id), username: plain(d.username), password: plain(d.password) }
          }).filter((r) => r.id > params.p_after && (r.username || r.password)).slice(0, params.p_limit))
        }
        for (const { id, ...fields } of params.p_items) {
          const hit = mine.find((r) => r.id === id)
          if (hit) hit.data = { ...(hit.data as Row), ...fields }
        }
        return reply(route, 200, params.p_items.length)
      }
      if (fn === 'ai_sync_pull' || fn === 'ai_sync_push' || fn === 'ai_sync_wipe') {
        const params = (req.postDataJSON() || {}) as Record<string, unknown>
        const sessStore = backend.tables.get('ai_chat_sessions') ?? new Map<string, Row>()
        backend.tables.set('ai_chat_sessions', sessStore)
        const profStore = backend.tables.get('ai_user_profiles') ?? new Map<string, Row>()
        backend.tables.set('ai_user_profiles', profStore)
        const maxSessions = 10

        if (fn === 'ai_sync_wipe') {
          const scope = String(params.p_scope || 'all')
          if (scope === 'all' || scope === 'sessions') {
            for (const [k, v] of [...sessStore.entries()]) {
              if (v.user_id === callerUid) sessStore.delete(k)
            }
          }
          if (scope === 'all' || scope === 'profile') {
            profStore.delete(callerUid)
          }
          return reply(route, 200, { ok: true })
        }

        if (fn === 'ai_sync_pull') {
          const since = Number(params.p_since || 0)
          const sessions = [...sessStore.values()]
            .filter((r) => r.user_id === callerUid && Number(r.syncedAt) > since)
            .sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
          const pRow = profStore.get(callerUid)
          const profile = pRow && (since === 0 || Number(pRow.syncedAt) > since) ? pRow.profile : null
          const cursor = Math.max(
            since,
            ...sessions.map((s) => Number(s.syncedAt || 0)),
            pRow ? Number(pRow.syncedAt || 0) : 0,
          )
          return reply(route, 200, { cursor, maxSessions, sessions, profile })
        }

        const prevMax = Math.max(
          0,
          ...[...sessStore.values()].filter((s) => s.user_id === callerUid).map((s) => Number(s.syncedAt || 0)),
          Number(profStore.get(callerUid)?.syncedAt || 0),
        )
        const now = Math.max(Date.now(), prevMax + 1)
        const incoming = Array.isArray(params.p_sessions) ? (params.p_sessions as Row[]) : []
        let hasActivePush = false
        for (const item of incoming) {
          const k = key(callerUid, item.id)
          const old = sessStore.get(k)
          const delAt = item.deletedAt ?? null
          if (delAt != null) {
            if (!old || Number(item.updatedAt) >= Number(old.updatedAt)) {
              sessStore.set(k, {
                user_id: callerUid,
                id: item.id,
                title: '',
                titleUpdatedAt: Number(old?.titleUpdatedAt || 0),
                turns: [],
                createdAt: Number(old?.createdAt || item.createdAt || delAt),
                updatedAt: Number(item.updatedAt || delAt),
                deletedAt: delAt,
                syncedAt: now,
              })
            }
          } else {
            hasActivePush = true
            const oldTitleTs = Number(old?.titleUpdatedAt || 0)
            const inTitleTs = Number(item.titleUpdatedAt || 0)
            const inUpd = Number(item.updatedAt || 0)
            const oldUpd = Number(old?.updatedAt || 0)
            if (!old || inUpd > oldUpd || (inTitleTs > oldTitleTs && old.deletedAt == null)) {
              sessStore.set(k, {
                user_id: callerUid,
                id: item.id,
                title: inTitleTs > oldTitleTs || inUpd > oldUpd ? String(item.title || '') : String(old?.title || ''),
                titleUpdatedAt: Math.max(oldTitleTs, inTitleTs),
                turns: inUpd > oldUpd || !old ? (item.turns as unknown[]) : old.turns,
                createdAt: old ? Math.min(Number(old.createdAt || inUpd), Number(item.createdAt || inUpd)) : Number(item.createdAt || inUpd),
                updatedAt: Math.max(oldUpd, inUpd),
                deletedAt: null,
                syncedAt: now,
              })
            }
          }
        }
        const prunedIds: string[] = []
        if (hasActivePush) {
          const active = [...sessStore.values()]
            .filter((r) => r.user_id === callerUid && r.deletedAt == null)
            .sort((a, b) => Number(b.updatedAt) - Number(a.updatedAt))
          for (const extra of active.slice(maxSessions)) {
            sessStore.delete(key(callerUid, extra.id))
            prunedIds.push(String(extra.id))
          }
        }
        let profileConflict = false
        if (params.p_profile && typeof params.p_profile === 'object') {
          const p = params.p_profile as Row
          const oldP = profStore.get(callerUid)
          if (oldP && Number((oldP.profile as Row).updatedAt || 0) > Number(p.updatedAt || 0)) {
            profileConflict = true
          } else {
            profStore.set(callerUid, { user_id: callerUid, profile: p, syncedAt: now })
          }
        }
        return reply(route, 200, { ok: true, cursor: now, maxSessions, prunedIds, profileConflict })
      }
      if (fn === 'my_entitlement') {
        return reply(route, 200, { plan_id: 'free', plan_name: '免费版', status: 'active', expires_at: null, features: {} })
      }
      if (fn === 'list_purchase_plans') return reply(route, 200, [])
      if (fn === 'request_my_device_wipe' || fn === 'cancel_my_device_wipe') {
        for (const id of req.postDataJSON().p_device_ids) {
          if (fn === 'request_my_device_wipe') backend.wipes.set(`${callerUid}|${id}`, Date.now())
          else backend.wipes.delete(`${callerUid}|${id}`)
        }
        return reply(route, 200, true)
      }
      if (fn === 'device_wipe_age') {
        const { p_uid, p_device_id } = req.postDataJSON()
        const at = backend.wipes.get(`${p_uid}|${p_device_id}`)
        return reply(route, 200, at === undefined ? null : Math.max(1, Math.floor((Date.now() - at) / 1000)))
      }
      if (fn === 'my_account_closed') return reply(route, 200, backend.closed.has(callerUid))
      return reply(route, 200, null)
    }
    if (target === 'deleted_item_graveyard') {
      const store = new Map(graveyardRows(backend).map((r) => [`${r.table_name}|${r.item_id}`, r]))
      backend.tables.set('deleted_item_graveyard', store)
    }
    const bearer = req.headers()['authorization'] || ''
    if (req.method() === 'POST' && [...backend.closed].some((sub) => bearer.endsWith(`e2e-at.${sub}`))) {
      return reply(route, 403, { message: 'account_closed', code: '42501' })
    }
    return handleRdb(backend, route, target, url, device)
  })
  // 同域 HTTP 云函数（元数据提取、favicon 等）：一律 404，保证零真实出站。
  // *.ulink.ren 覆盖 dev 形态的假基址 test.ulink.ren（playwright.config L1 注入的 VITE_CLOUDBASE_FN_BASE）。
  // 需要具体响应的云函数（ai-chat 等）由 spec 自己 page.route——page 级路由优先于 context 级。
  await context.route((u) => (u.hostname === 'ulink.ren' || u.hostname.endsWith('.ulink.ren')) && !/\.(png|svg|ico|webp|jpg)$/.test(u.pathname), (route) =>
    route.request().method() === 'OPTIONS'
      ? route.fulfill({ status: 204, headers: CORS })
      : reply(route, 404, { ok: false, error: 'e2e_not_mocked' }),
  )
}

/** 经真实 UI 用密码登录（网关已 mock） */
export async function loginViaUi(page: Page, email = CB_USER.email) {
  const drawer = page.getByTestId('lv-settings-drawer')
  if (!(await drawer.isVisible())) await page.getByTestId('lv-btn-settings').click()
  await drawer.waitFor({ state: 'visible', timeout: 10000 })
  await page.getByRole('button', { name: '登录 / 注册' }).click()
  await submitPasswordLogin(page, email)
}

/** 登录弹窗已打开时（不论从哪个入口）：走密码登录并等弹窗关闭 */
export async function submitPasswordLogin(page: Page, email = CB_USER.email) {
  const modal = page.locator('.modal-mask.open')
  await modal.getByText('密码登录').click()
  await modal.locator('input[type=email]:visible').fill(email)
  await modal.locator('input[type=password]:visible').fill('Passw0rd123')
  const loginBtn = modal.locator('#authPasswordLoginBtn')
  await expect(loginBtn).toBeEnabled({ timeout: 5000 })
  // 等待弹窗 spring 与密码槽 0fr→1fr CSS 动画结束再点，避免首轮冷启下 Playwright 报 element is not stable
  await modal.evaluate((el) =>
    Promise.race([
      Promise.allSettled(el.getAnimations({ subtree: true }).map((a) => a.finished)),
      new Promise((r) => setTimeout(r, 600)),
    ]),
  )
  await loginBtn.click()
  await expect(page.locator('.modal-mask.open')).toHaveCount(0, { timeout: 15000 })
}
