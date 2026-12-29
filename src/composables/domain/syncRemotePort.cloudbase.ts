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

/** 同步表主键：027_per_user_id_composite_pk 起为复合主键 */
const ON_CONFLICT = 'user_id,id'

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
  const run: Traffic['run'] = async (kind, send) => {
    traffic ??= loadTraffic().then(m => m.createSyncTraffic()).catch(e => {
      traffic = undefined
      throw e
    })
    return (await traffic).run(kind, send)
  }
  return {
    async upsert(table, row) {
      const r = await run('write', () => db.from(table).upsert(row, { onConflict: ON_CONFLICT }))
      const error = toPortError(r.error)
      if (error) return { data: r.data, error }
      // #27: CloudBase rdb js-sdk 的 .upsert() 本身不返回受影响行、也不给 count
      //（真实 SDK 非 PostgREST 风格，见项目记忆），无法像 Supabase 那样从响应读行数。
      // 按 onConflict 复合主键 (user_id,id) 回查一次 head count：确认写入确实生效，
      // RLS 静默 0 行时回查 0 → count=0，syncPush 与 update 同口径判失败、不静默出队。
      // 后端限制：若云端已存在同 (user_id,id) 旧行且本次 UPDATE 被 RLS 静默拒绝，
      // 回查仍会命中旧行（count≥1）无法区分「写入成功」——此场景只能由服务端
      // RLS/触发器兜底，客户端无法可靠判定，记录于此。
      const rows = (Array.isArray(row) ? row : [row]) as Array<Record<string, unknown>>
      const userId = rows[0]?.user_id
      const ids = rows.map((x) => x.id).filter((id) => id != null)
      let count: number | null = null
      if (userId != null && ids.length > 0) {
        const c = await run('confirm', () => db
          .from(table)
          .select('*', { count: 'exact', head: true })
          .eq('user_id', userId)
          .in('id', ids))
        if (c.error) return { data: null, error: toPortError(c.error) }
        count = typeof c.count === 'number' ? c.count : null
        if (rows.length > 1 && count != null && count > 0 && count < rows.length) {
          // 仅部分命中时核对完整内容。只查 id 会把云端旧版本误当作已写入。
          const check = await run('confirm', () => db.from(table).select('*').eq('user_id', userId).in('id', ids))
          if (check.error) return { data: null, error: toPortError(check.error) }
          const confirmedIds: string[] = []
          if (Array.isArray(check.data)) {
            for (const remote of check.data) {
              const sent = rows.find(row => row.id === remote?.id)
              if (!sent || remote.user_id !== userId || typeof sent.id !== 'string') continue
              if (Object.keys(sent).every(k => Object.prototype.hasOwnProperty.call(remote, k) &&
                JSON.stringify(sent[k]) === JSON.stringify(remote[k]))) confirmedIds.push(sent.id)
            }
          }
          return { data: r.data, error: null, count, confirmedIds }
        }
      }
      return { data: r.data, error: null, count }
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
