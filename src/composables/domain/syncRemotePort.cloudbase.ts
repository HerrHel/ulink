/**
 * syncRemotePort.cloudbase — SyncRemotePort 的 CloudBase PG 实现
 *
 * 与 Supabase 实现的语义必须完全一致（syncPush 依赖 update 的 count 区分
 * 「更新成功」与「无匹配行静默失败」，误判会永久出队丢掉本地变更）。
 *
 * 实测差异与应对：
 * 1. **upsert 冲突目标**：显式传 `onConflict: 'user_id,id'`。CloudBase 目标库是
 *    全新库，主键从建表起就是 027 迁移定下的复合主键 `(user_id, id)`，不存在
 *    Supabase 那边「主键 DDL 与前端资源无法原子切换」的历史包袱，因此可以写死。
 * 2. **update 的影响行数**：CloudBase 若原生返回 `count` 就直接用；否则补一次
 *    `select('*', { count:'exact', head:true })` 取命中行数。多一次往返，
 *    但保住了「count=0 即无匹配」这一关键判据。
 * 3. **分页**：沿用 `fetchAllPages`，PostgREST/CloudBase 都有单页行数上限，
 *    全量对账必须分页，否则超限后静默截断会把未返回条目误判为已删。
 */
import {
  fetchAllPages,
  runPageQuery,
  type PageableQuery,
  type SyncPortError,
  type SyncPortResult,
  type SyncRemotePort,
  type SyncTable,
} from './syncPortCore.js'
import type { createSyncTraffic } from './syncTraffic.js'
import { getCbDb, type RdbClient } from '../../lib/cloudbase.js'
import { loadOptionalChunk, retryChunkUrl } from '../../lib/chunkLoadRecovery.js'

function toPortError(e: { message: string; code?: string } | null): SyncPortError {
  return e ? { message: e.message, code: e.code } : null
}

/**
 * update 影响行数解析：
 * - 原生带 count（r.count !== undefined && !== null）→ 直接用
 * - 否则补 head count 查询
 */
async function resolveUpdateCount(
  db: RdbClient,
  table: SyncTable,
  id: string,
  userId: string,
  run: ReturnType<typeof createSyncTraffic>['run'],
  nativeCount: number | null | undefined,
): Promise<Pick<SyncPortResult, 'count' | 'error'>> {
  if (typeof nativeCount === 'number') return { count: nativeCount, error: null }
  const c = await run('confirm', () => db
    .from(table)
    .select('*', { count: 'exact', head: true })
    .eq('id', id)
    .eq('user_id', userId))
  if (c.error) return { error: toPortError(c.error) }
  return { count: typeof c.count === 'number' ? c.count : null, error: null }
}

/** 只取 since（服务器时间，毫秒）之后写入的行；0 = 不过滤，写入时间为空的行也要拉到 */
function writtenAfter<Q extends { gt(column: string, value: unknown): Q }>(q: Q, since: number): Q {
  return since > 0 ? q.gt('updated_at', new Date(since).toISOString()) : q
}

type TrafficModule = typeof import('./syncTraffic.js')
let _trafficError: unknown

/** 调度器拿不到时同步稍后重试即可，不能触发整页刷新；错误按网络问题归类，不计入推送重试次数 */
async function loadTraffic(): Promise<TrafficModule> {
  const url = _trafficError ? retryChunkUrl('syncTraffic', _trafficError) : ''
  try {
    return await loadOptionalChunk<TrafficModule>(() => url
      ? import(/* @vite-ignore */ url)
      : import('./syncTraffic.js'))
  } catch (e) {
    _trafficError = e
    console.warn('[sync] 调度器加载失败', e)
    throw new Error('网络异常，同步组件加载失败，请稍后重试')
  }
}

export function createCloudBaseSyncPort(db: RdbClient = getCbDb()): SyncRemotePort {
  // 本地使用无需调度器，首次访问远端才加载。加载失败后允许下一轮重试。
  type Traffic = ReturnType<typeof createSyncTraffic>
  let traffic: Promise<Traffic> | undefined
  const ready = () => {
    traffic ??= loadTraffic().then(m => m.createSyncTraffic()).catch(e => {
      traffic = undefined
      throw e
    })
    return traffic
  }
  const run: Traffic['run'] = async (kind, send) => (await ready()).run(kind, send)
  return {
    async selectDelta(tables, uid, since) {
      return (await ready()).delta(db, this, tables, uid, since)
    },
    async upsert(table, row) {
      return (await ready()).upsert(db, table, row, toPortError)
    },

    async update(table, id, userId, patch) {
      const r = await run('write', () => db
        .from(table)
        .update(patch, { count: 'exact' })
        .eq('id', id)
        .eq('user_id', userId))
      const error = toPortError(r.error)
      if (error) return { data: null, error }
      const confirmation = await resolveUpdateCount(db, table, id, userId, run, r.count)
      return { data: r.data, ...confirmation }
    },

    async delete(table, id, userId) {
      const r = await run('write', () => db.from(table).delete().eq('id', id).eq('user_id', userId))
      return { data: r.data, error: toPortError(r.error) }
    },

    async selectSince(table, userId, since) {
      return fetchAllPages<unknown>((from, to) =>
        run('pull', () => runPageQuery<unknown>(
          writtenAfter(db.from(table).select('*').eq('user_id', userId), since) as unknown as PageableQuery,
          ['updated_at', 'id'],
          from,
          to,
          toPortError, userId,
        )),
      )
    },

    async selectSoftDeleted(table, userId, since) {
      return fetchAllPages<{ id: string; updated_at_num?: number }>((from, to) =>
        run('pull', () => runPageQuery<{ id: string; updated_at_num?: number }>(
          writtenAfter(
            db.from(table).select('id, updated_at_num').eq('user_id', userId).not('deleted_at', 'is', null),
            since,
          ) as unknown as PageableQuery,
          ['updated_at', 'id'],
          from,
          to,
          toPortError, userId,
        )),
      )
    },

    versionedIds: true,
    inlineSoftDeletes: true,
    async selectAllIds(table, userId, versions = false) {
      return fetchAllPages<{ id: string }>((from, to) =>
        run('inventory', () => runPageQuery<{ id: string }>(
          db.from(table).select(versions ? 'id, updated_at' : 'id').eq('user_id', userId) as unknown as PageableQuery,
          ['id'],
          from,
          to,
          toPortError, userId,
        )),
      )
    },

    async isAccountClosed() {
      const r = await db.rpc<boolean>('my_account_closed')
      return { data: r.data === true, error: toPortError(r.error) }
    },

    async selectGraveyardIds(userId) {
      return fetchAllPages<{ table_name: string; item_id: string }>((from, to) =>
        run('pull', () => runPageQuery<{ table_name: string; item_id: string }>(
          db
            .from('deleted_item_graveyard')
            .select('table_name, item_id')
            .eq('user_id', userId) as unknown as PageableQuery,
          ['table_name', 'item_id'],
          from,
          to,
          toPortError, userId,
        )),
      )
    },
  }
}
