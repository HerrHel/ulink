/**
 * aiSyncMerge.ts — AI 会话双向合并与增量推拉计划（纯函数，无网络/DOM/Pinia 依赖）
 */
import type { AiSyncLocalState, AiSessionTombstone } from './aiSyncBus.js'
import {
  pruneSessionForCloud,
  type AiChatSession,
  type ChatTurn,
  type CloudAiSessionPayload,
} from './chatSessions.js'

export interface CloudAiSessionRow {
  id: string
  title: string
  titleUpdatedAt?: number
  turns: ChatTurn[]
  createdAt: number
  updatedAt: number
  deletedAt: number | null
  syncedAt?: number
}

export interface MergeAiSessionsInput {
  localSessions: AiChatSession[]
  remoteRows: CloudAiSessionRow[]
  syncState: AiSyncLocalState
  maxSessions: number
  isInitialPull: boolean
}

export interface MergeAiSessionsResult {
  mergedSessions: AiChatSession[]
  localChanged: boolean
  sessionsToPush: CloudAiSessionPayload[]
  remainingDirtyIds: string[]
  remainingTombstones: AiSessionTombstone[]
}

/** 合并远端裁剪版 turns 时，按 turn.id 保留本机未上云的富本地字段（思考链 / 后台上下文 / 发送摘要） */
function mergeTurnsWithLocalRichFields(remoteTurns: ChatTurn[], localTurns?: ChatTurn[]): ChatTurn[] {
  if (!localTurns?.length) return remoteTurns
  const localById = new Map(localTurns.map((t) => [t.id, t]))
  return remoteTurns.map((rt) => {
    const lt = localById.get(rt.id)
    if (!lt) return rt
    return {
      ...rt,
      ...(lt.reasoning !== undefined ? { reasoning: lt.reasoning } : {}),
      ...(lt.promptContent !== undefined ? { promptContent: lt.promptContent } : {}),
      ...(lt.sendSummary !== undefined ? { sendSummary: lt.sendSummary } : {}),
    }
  })
}

export function mergeAiSessionsForSync(input: MergeAiSessionsInput): MergeAiSessionsResult {
  const { localSessions, remoteRows, syncState, maxSessions, isInitialPull } = input
  const localMap = new Map<string, AiChatSession>()
  for (const s of localSessions) {
    if (s && typeof s.id === 'string') localMap.set(s.id, s)
  }

  const dirtySet = new Set(syncState.dirtySessionIds)
  const delMap = new Map<string, number>()
  for (const t of syncState.deletedSessions) {
    if (t?.id) delMap.set(t.id, Math.max(delMap.get(t.id) ?? 0, t.deletedAt))
  }

  const remoteMap = new Map<string, CloudAiSessionRow>()
  let localChanged = false

  for (const r of remoteRows) {
    if (!r || typeof r.id !== 'string') continue
    remoteMap.set(r.id, r)

    if (r.deletedAt != null) {
      const local = localMap.get(r.id)
      if (local && local.space !== 'vault') {
        if ((local.updatedAt || 0) <= r.deletedAt) {
          localMap.delete(r.id)
          dirtySet.delete(r.id)
          localChanged = true
        } else {
          // 本机在删除时间之后又有新提问/编辑：保留本地并重新推送
          dirtySet.add(r.id)
        }
      }
      const localDelAt = delMap.get(r.id)
      if (localDelAt !== undefined && localDelAt <= r.deletedAt) {
        delMap.delete(r.id)
      }
      continue
    }

    // 远端为存活会话
    const localDelAt = delMap.get(r.id)
    if (localDelAt !== undefined && localDelAt >= (r.updatedAt || 0)) {
      // 本机在远端更新时间之后主动删除了该会话：跳过复活，保留墓碑待推
      continue
    }
    if (localDelAt !== undefined) {
      delMap.delete(r.id)
    }

    const local = localMap.get(r.id)
    if (local?.space === 'vault') continue

    if (!local || (r.updatedAt || 0) > (local.updatedAt || 0)) {
      const mergedTurns = mergeTurnsWithLocalRichFields(Array.isArray(r.turns) ? r.turns : [], local?.turns)
      if (mergedTurns.length === 0) continue
      const localTitleTs = local?.titleUpdatedAt || 0
      const remoteTitleTs = r.titleUpdatedAt || 0
      const keepLocalTitle = !!local && localTitleTs > remoteTitleTs && localTitleTs > (r.updatedAt || 0)
      localMap.set(r.id, {
        id: r.id,
        title: keepLocalTitle ? local.title : (typeof r.title === 'string' ? r.title : ''),
        ...(Math.max(localTitleTs, remoteTitleTs) > 0
          ? { titleUpdatedAt: Math.max(localTitleTs, remoteTitleTs) }
          : {}),
        turns: mergedTurns,
        createdAt: r.createdAt || r.updatedAt || Date.now(),
        updatedAt: r.updatedAt || Date.now(),
      })
      if (keepLocalTitle) dirtySet.add(r.id)
      else dirtySet.delete(r.id)
      localChanged = true
    } else if ((r.titleUpdatedAt || 0) > (local.titleUpdatedAt || 0)) {
      // 仅标题在其他端被重命名：同步新标题但不改本机 updatedAt，保住历史排序
      localMap.set(r.id, {
        ...local,
        title: typeof r.title === 'string' ? r.title : '',
        titleUpdatedAt: r.titleUpdatedAt,
      })
      if ((local.updatedAt || 0) === (r.updatedAt || 0)) dirtySet.delete(r.id)
      localChanged = true
    } else if ((local.titleUpdatedAt || 0) > (r.titleUpdatedAt || 0) && local.turns.length > 0) {
      dirtySet.add(r.id)
    } else if ((local.updatedAt || 0) === (r.updatedAt || 0)) {
      dirtySet.delete(r.id)
    } else if (local.turns.length > 0) {
      dirtySet.add(r.id)
    }
  }

  // 首次全量同步：把本机尚未在云端且非私密空间的会话补推上云（最多填满套餐窗口，避免无效推送后立刻被淘汰）
  if (isInitialPull && maxSessions > 0) {
    const remoteActiveSorted = remoteRows
      .filter((r) => r.deletedAt == null)
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    const cutoffUpdatedAt =
      remoteActiveSorted.length >= maxSessions ? (remoteActiveSorted[maxSessions - 1]?.updatedAt ?? 0) : -1

    const backfill = Array.from(localMap.values())
      .filter(
        (s) =>
          s.space !== 'vault' &&
          s.turns.length > 0 &&
          !remoteMap.has(s.id) &&
          !delMap.has(s.id) &&
          (cutoffUpdatedAt < 0 || (s.updatedAt || 0) > cutoffUpdatedAt),
      )
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .slice(0, maxSessions)

    for (const s of backfill) {
      dirtySet.add(s.id)
    }
  }

  const mergedSessions = Array.from(localMap.values()).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))

  // 组装待推送批次：脏活跃会话 + 删除墓碑（总计严格不超过服务端单批 60 条上限）
  const activePayloads: CloudAiSessionPayload[] = []
  for (const id of dirtySet) {
    const s = localMap.get(id)
    if (!s) continue
    const pruned = pruneSessionForCloud(s)
    if (pruned) activePayloads.push(pruned)
  }
  activePayloads.sort((a, b) => b.updatedAt - a.updatedAt)

  const cappedActive = activePayloads.slice(0, Math.max(1, maxSessions))
  const tombPayloads: CloudAiSessionPayload[] = Array.from(delMap.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, Math.max(0, 55 - cappedActive.length))
    .map(([id, deletedAt]) => ({
      id,
      title: '',
      turns: [],
      createdAt: deletedAt,
      updatedAt: deletedAt,
      deletedAt,
    }))

  const sessionsToPush = [...cappedActive, ...tombPayloads]

  return {
    mergedSessions,
    localChanged,
    sessionsToPush,
    remainingDirtyIds: Array.from(dirtySet),
    remainingTombstones: Array.from(delMap.entries()).map(([id, deletedAt]) => ({ id, deletedAt })),
  }
}
