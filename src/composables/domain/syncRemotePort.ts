/**
 * syncRemotePort — 同步远端 IO 端口
 *
 * push/pull/initialSync id probe 经此接口访问表数据；生产实现见 syncRemotePort.cloudbase.ts。
 * 单测注入 fake port（setSyncRemotePort / createMemorySyncPort），无需 mock 整个云端 SDK。
 * 2026-11-29（Supabase 退役 P3-c）：删除原 createSupabaseSyncPort。
 */
import { createCloudBaseSyncPort } from './syncRemotePort.cloudbase.js'
import {
  fetchAllPages,
  type SyncPortError,
  type SyncPortResult,
  type SyncRemotePort,
  type SyncTable,
} from './syncPortCore.js'

// 契约与分页工具仍从本模块导出，保持既有调用方与测试的导入路径不变
export type { SyncPortError, SyncPortResult, SyncRemotePort, SyncTable }
export { fetchAllPages }

let _injected: SyncRemotePort | null = null
let _default: SyncRemotePort | null = null

/**
 * 默认端口 = CloudBase PG 驱动，惰性创建。
 *
 * 惰性而非模块顶层求值，是为了让 `setSyncRemotePort` 注入在任何调用顺序下都优先，
 * 同时避免 import 阶段就碰 CloudBase 单例初始化。
 */
function defaultPort(): SyncRemotePort {
  if (!_default) {
    _default = createCloudBaseSyncPort()
  }
  return _default
}

/** 生产与默认：CloudBase port；测试可 setSyncRemotePort 注入 */
export function getSyncRemotePort(): SyncRemotePort {
  return _injected ?? defaultPort()
}

/** 测试专用：注入 fake port；传 null 恢复默认 */
export function setSyncRemotePort(port: SyncRemotePort | null): void {
  _injected = port
}

/** 测试专用：清空惰性默认 port，便于切换后端开关后重新求值 */
export function __resetDefaultSyncPortForTest(): void {
  _default = null
}

/** 内存 fake：单测推演 per-op / 死信 / pull / reconcile */
export function createMemorySyncPort(opts?: {
  upsertError?: (table: SyncTable, row: Record<string, unknown>) => SyncPortError
  /** upsert 受影响行数：默认 1（单条）/ 行数（批量）；注入 0 模拟「RLS 静默 0 行」(#27) */
  upsertCount?: () => number | null
  updateError?: () => SyncPortError
  deleteError?: () => SyncPortError
  /** update 受影响行数：默认 1（命中）；传 0 模拟「无匹配 update」（远端行已删/不存在/RLS 拒绝） */
  updateCount?: () => number | null
  sinceRows?: Partial<Record<SyncTable, unknown[]>>
  softDeleted?: Partial<Record<SyncTable, Array<{ id: string; updated_at_num?: number }>>>
  allIds?: Partial<Record<SyncTable, Array<{ id: string }>>>
  allIdsError?: Partial<Record<SyncTable, SyncPortError>>
  selectSinceError?: SyncPortError
  /** 032 墓园行：补推排除判据（_enqueueMissingToCloud） */
  graveyard?: Array<{ table_name: string; item_id: string }>
  graveyardError?: SyncPortError
  /** 当前账号已注销 */
  accountClosed?: boolean
}): SyncRemotePort & {
  upserts: Array<{ table: SyncTable; row: Record<string, unknown> }>
  updates: Array<{ table: SyncTable; id: string; patch: Record<string, unknown> }>
  deletes: Array<{ table: SyncTable; id: string }>
} {
  const upserts: Array<{ table: SyncTable; row: Record<string, unknown> }> = []
  const updates: Array<{ table: SyncTable; id: string; patch: Record<string, unknown> }> = []
  const deletes: Array<{ table: SyncTable; id: string }> = []

  return {
    upserts,
    updates,
    deletes,
    async upsert(table, row) {
      // #27: 与生产 port 一致带 count。默认命中（单条 1 / 批量行数），
      // 测试可注入 upsertCount()=0 让 syncPush 的 `count===0` 判据生效。
      const count = opts?.upsertCount ? opts.upsertCount() : undefined
      if (Array.isArray(row)) {
        for (const r of row) {
          const err = opts?.upsertError?.(table, r) ?? null
          if (!err) upserts.push({ table, row: r })
          if (err) return { data: null, error: err, count }
        }
        return { data: null, error: null, count: count ?? row.length }
      }
      const err = opts?.upsertError?.(table, row) ?? null
      if (!err) upserts.push({ table, row })
      return { data: null, error: err, count: count ?? 1 }
    },
    async update(table, id, _userId, patch) {
      const err = opts?.updateError?.() ?? null
      if (!err) updates.push({ table, id, patch })
      // 默认 count=1（命中）；测试可注入 updateCount()=0 模拟无匹配 update
      const count = opts?.updateCount ? opts.updateCount() : 1
      return { data: null, error: err, count }
    },
    async delete(table, id) {
      const err = opts?.deleteError?.() ?? null
      if (!err) deletes.push({ table, id })
      return { data: null, error: err }
    },
    async selectSince(table) {
      if (opts?.selectSinceError) return { data: null, error: opts.selectSinceError }
      return { data: opts?.sinceRows?.[table] ?? [], error: null }
    },
    async selectSoftDeleted(table) {
      return { data: opts?.softDeleted?.[table] ?? [], error: null }
    },
    async selectAllIds(table) {
      const err = opts?.allIdsError?.[table] ?? null
      if (err) return { data: null, error: err }
      return { data: opts?.allIds?.[table] ?? [], error: null }
    },
    async isAccountClosed() {
      return { data: opts?.accountClosed ?? false, error: null }
    },
    async selectGraveyardIds() {
      if (opts?.graveyardError) return { data: null, error: opts.graveyardError }
      return { data: opts?.graveyard ?? [], error: null }
    },
  }
}
