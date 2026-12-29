/**
 * syncPortCore — 同步端口共享契约
 *
 * 单独成文件的目的：让 Supabase 实现与 CloudBase 实现都能引用同一套类型与分页工具，
 * 而 `syncRemotePort.ts` 又要 import CloudBase 实现来做后端选择——若类型与工具留在
 * `syncRemotePort.ts` 就会形成 ESM 循环依赖（syncRemotePort ↔ syncRemotePort.cloudbase）。
 */
import type { OpTable } from '../../stores/storage.js'

export type SyncTable = OpTable

export type SyncPortError = { message: string; code?: string } | null

export type SyncPortResult<T = unknown> = {
  data: T | null
  error: SyncPortError
  /** 受影响行数（仅 update 携带）：不带 count 时为 null，
   *  带 {count:'exact'} 时为实际命中行数；0 = 无匹配行（远端该 id 不存在/已删/RLS 拒绝）。
   *  syncPush 据此区分「成功更新 N 行」与「无匹配 update 静默成功」，后者会丢本地变更。 */
  count?: number | null
  /** 批次部分命中时，逐字段核对通过的记录无需再写一次。 */
  confirmedIds?: string[]
}

export interface SyncRemotePort {
  upsert(table: SyncTable, row: Record<string, unknown> | Array<Record<string, unknown>>): Promise<SyncPortResult>
  update(
    table: SyncTable,
    id: string,
    userId: string,
    patch: Record<string, unknown>,
  ): Promise<SyncPortResult>
  delete(table: SyncTable, id: string, userId: string): Promise<SyncPortResult>
  /** since：服务器写入时间（毫秒），只返回其后写入的行；0 = 全部 */
  selectDelta?(tables: SyncTable[], userId: string, since: number): Promise<SyncPortResult<unknown[]>[]>
  slowPoll?: boolean
  selectSince(table: SyncTable, userId: string, since: number): Promise<SyncPortResult<unknown[]>>
  selectSoftDeleted(
    table: SyncTable,
    userId: string,
    since: number,
  ): Promise<SyncPortResult<Array<{ id: string; updated_at_num?: number }>>>
  selectAllIds(table: SyncTable, userId: string, versions?: boolean): Promise<SyncPortResult<Array<{ id: string; updated_at?: string | null }>>>
  readonly versionedIds?: boolean
  /** selectSince 同时返回软删除行和 deleted_at，可避免对同一时间窗重复查询。 */
  readonly inlineSoftDeletes?: boolean
  /**
   * 墓园查询（032 迁移 deleted_item_graveyard）：已被任意端彻底删除（物理 DELETE）
   * 的条目 id。补推判据（_enqueueMissingToCloud）据此把「云端缺 id」中真正属于
   * 「远端已彻底删」的部分排除——存活快照重推会被服务端 032 触发器拦截成静默
   * no-op，客户端预排除可避免每次 initialSync 反复入队注定失败的 op。
   */
  selectGraveyardIds(userId: string): Promise<SyncPortResult<Array<{ table_name: string; item_id: string }>>>
  /** 当前登录账号是否已注销（账号删掉后，其他设备已签发的令牌到期前仍能用） */
  isAccountClosed?(): Promise<SyncPortResult<boolean>>
}

/**
 * 可分页查询构建器的最小公共形态：Supabase PostgREST builder、CloudBase rdb builder
 * 与单测桩都满足。order / range 可能缺失（部分测试桩、旧 SDK），按特性探测降级。
 */
export interface PageableQuery extends PromiseLike<{ data: unknown; error: unknown }> {
  order?: (column: string, opts: { ascending: boolean }) => PageableQuery
  range?: (from: number, to: number) => PageableQuery
}

/**
 * 执行一页查询（selectSince / selectSoftDeleted / selectAllIds / selectGraveyardIds 共用）：
 * 按 orderBy 依次升序排序（保证分页稳定），支持 range 时取 [from, to]，
 * 不支持 range 时 hasRange=false，fetchAllPages 只取一页即停。
 * 收口前两种端口里同一段逻辑各复制 4 份且都用 `let q: any`。
 */
export async function runPageQuery<T>(
  query: PageableQuery,
  orderBy: readonly string[],
  from: number,
  to: number,
  toError: (err: { message: string; code?: string } | null) => SyncPortError,
  owner?: string,
): Promise<{ data: T[] | null; error: SyncPortError; hasRange: boolean }> {
  let q = query
  if (typeof q.order === 'function') {
    for (const column of orderBy) q = q.order ? q.order(column, { ascending: true }) : q
  }
  const hasRange = typeof q.range === 'function'
  if (hasRange && q.range) q = q.range(from, to)
  const r = await q
  // 仅列表接口使用此校验。缺失、串号或无主键的响应不能当作空库参与对账。
  if (owner && !r.error && (!Array.isArray(r.data) || r.data.some(row =>
    !row || (row.user_id !== undefined && row.user_id !== owner) ||
    (orderBy[0] === 'table_name'
      ? typeof row.table_name !== 'string' || !row.table_name || typeof row.item_id !== 'string' || !row.item_id
      : typeof row.id !== 'string' || !row.id)
  ))) return { data: null, error: { message: 'Invalid sync page' }, hasRange }
  // 两种 SDK 的 error 都是 { message, code? } | null（PostgREST 错误形态）
  return { data: (r.data as T[]) || null, error: toError(r.error as { message: string; code?: string } | null), hasRange }
}

/**
 * PostgREST 默认每页最多 1000 行限制；全量 ID 探测、软删查询与墓园对账必须分页遍历，
 * 否则超过 1000 条后数据被静默截断，导致全量对账（reconcile）把本地未返回的存活/已删条目误判误删。
 */
export async function fetchAllPages<T>(
  queryFn: (from: number, to: number) => Promise<{
    data: T[] | null
    error: { message: string; code?: string } | null
    hasRange?: boolean
  }>,
): Promise<SyncPortResult<T[]>> {
  const PAGE_SIZE = 1000
  let from = 0
  const all: T[] = []
  // 各端口均按唯一键稳定排序。每页重读上一页末行，边界漂移时丢弃整轮，
  // 避免把跳行的结果交给全量对账或据此推进增量水位。
  const seen = new Set<string>()
  let retries = 0
  while (true) {
    let res: {
      data: T[] | null
      error: { message: string; code?: string } | null
      hasRange?: boolean
    }
    try {
      res = await queryFn(from, from + PAGE_SIZE - 1)
    } catch (err: unknown) {
      return {
        data: null,
        error: { message: err instanceof Error ? err.message : String(err) },
      }
    }
    if (res.error) {
      return { data: null, error: { message: res.error.message, code: res.error.code } }
    }
    // 首页返回 null 时忠实透传 null（与旧契约中 data || null 一致）
    if (res.data === null && from === 0) {
      return { data: null, error: null }
    }
    const page = res.data || []
    let drift = from > 0 && (!page.length || JSON.stringify(page[0]) !== JSON.stringify(all[from]))
    for (let i = from ? 1 : 0; !drift && i < page.length; i++) {
      const row = page[i] as { id?: string; table_name?: string; item_id?: string }
      const key = row.id ?? JSON.stringify([row.table_name, row.item_id])
      drift = seen.has(key)
      seen.add(key)
      all.push(page[i])
    }
    if (drift) {
      if (++retries > 1) return { data: null, error: { message: 'Sync pagination changed during read' } }
      all.length = from = 0
      seen.clear()
      continue
    }
    if (page.length < PAGE_SIZE || !res.hasRange) {
      break
    }
    from = all.length - 1
  }
  return { data: all, error: null }
}

/** 对比两条排序路径的逐行版本，只有两份读取完全一致才能用于破坏性对账。 */
export function sameVersions(rows: unknown[] | null, manifest: Array<{ id: string; updated_at?: string | null }> | null): boolean {
  if (!rows || !manifest || rows.length !== manifest.length) return false
  const versions = new Map(manifest.map(r => [r.id, r.updated_at]))
  if (versions.size !== manifest.length) return false
  for (const row of rows as Array<{ id: string; updated_at?: string | null }>) {
    if (versions.get(row.id) !== row.updated_at || !versions.delete(row.id)) return false
  }
  return true
}
