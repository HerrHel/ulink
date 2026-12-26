/**
 * keyAuditCloud.ts — keyAuditKit 的内存云端。
 * 单独成文件且不引用任何业务模块：vi.mock('lib/dbApi') 的工厂要加载它，引了 store 会循环等待。
 */
export type Row = Record<string, unknown> & { id: string }
export const TABLES = ['bookmarks', 'sibling_groups', 'categories', 'custom_attributes'] as const

export const cloud = {
  security: {} as Record<string, unknown>,
  failRead: false,
  failWrite: false,
  tables: {} as Record<string, Map<string, Row>>,
  reset() {
    this.security = {}
    this.failRead = this.failWrite = false
    for (const t of TABLES) this.tables[t] = new Map()
  },
}

/** 供 vi.mock('lib/dbApi') 使用 */
export function fakeDbFrom(table: string) {
  const read = async () => {
    if (table !== 'user_security') return { data: null, error: null }
    if (cloud.failRead) return { data: null, error: { message: '503' } }
    return { data: Object.keys(cloud.security).length ? structuredClone(cloud.security) : null, error: null }
  }
  const chain: Record<string, unknown> = {}
  for (const m of ['select', 'eq', 'order', 'limit', 'in', 'gt', 'delete', 'insert']) chain[m] = () => chain
  chain.maybeSingle = read
  chain.single = read
  chain.then = (ok: (v: unknown) => unknown) => Promise.resolve({ data: [], error: null }).then(ok)
  chain.upsert = async (p: Record<string, unknown>) => {
    if (table !== 'user_security') return { error: null }
    if (cloud.failWrite) return { error: { message: '503' } }
    Object.assign(cloud.security, structuredClone(p))
    return { error: null }
  }
  return chain
}
