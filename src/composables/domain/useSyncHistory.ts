/**
 * useSyncHistory — 版本历史管理（本地 + 云端合并）
 * C2：本地用户也支持历史版本，本地用 IndexedDB 留底，云端登录用户合并去重。
 */
import { isThreePartCipher, isUnreadablePassword } from '../../crypto.js'
import { dbFrom } from '../../lib/dbApi.js'
import { useDataStore } from '../../stores/data.js'
import { useUIStore } from '../../stores/ui.js'
import { useE2EStore } from '../../stores/e2e.js'
import { saveAppData } from '../../stores/app.js'
import { CAT_UNCATEGORIZED } from '../../config/constants.js'
import { useAuth } from './useAuth.js'
import { useE2ECipher } from './e2eCipher.js'
import { _parseRemotePassword } from './useSyncMapping.js'
import { fetchLocalHistory, getLocalHistoryVersion, type LocalHistoryVersion } from '../../stores/storage.js'
import { readVaultHistory } from '../../stores/vaultHistory.js'
import { inPrivateSpace } from '../../lib/privateSpace.js'
import { EditorManager } from '../../lib/editor.js'
import type { EntityType, Bookmark } from '../../types.js'

export function _getUserId(): string | null {
  const auth = useAuth()
  return auth.user?.id ?? null
}

/**
 * 单次 insert 的快照条数上限。
 * 首次登录/注册的用户首轮基线上传会把本机所有 bookmark/group 快照一次性写进
 * data_history；notes 字段可达数十 KB，几百条合并成一个请求容易超出网关 payload
 * 上限 → 整批 insert 失败（fire-and-forget，静默丢历史）。分块发送。
 */
const HISTORY_INSERT_CHUNK = 50

/** 保存旧状态到云端版本历史（服务端触发器自动清理超过 10 条的旧版本） */
export async function _saveHistory(userId: string, items: Array<{ id: string; type: string; data: Record<string, any> }>) {
  if (!items.length) return
  try {
    for (let i = 0; i < items.length; i += HISTORY_INSERT_CHUNK) {
      const chunk = items.slice(i, i + HISTORY_INSERT_CHUNK)
      const { error } = await dbFrom('data_history').insert(
        chunk.map(c => ({ user_id: userId, item_id: c.id, item_type: c.type, data: c.data })),
      )
      // 单块失败不阻断后续块：历史是尽力而为的旁路写入，主同步链路不受其影响
      if (error) console.warn('[sync] history save failed:', error.message)
    }
  } catch (e) {
    console.warn('[sync] history save failed:', e)
  }
}

export interface HistoryVersion {
  id: number
  data: unknown
  created_at: string
}

/** 取历史版本：本地 + 云端合并，按 created_at 降序，相同时间戳去重（保留云端） */
export async function fetchHistory(itemId: string): Promise<HistoryVersion[]> {
  const ui = useUIStore()
  const max = ui.historyMax || 10
  const local = inPrivateSpace() ? await readVaultHistory(itemId) : fetchLocalHistory(itemId)

  // HIST-1：未登录时跳过云端查询。旧实现未检查登录状态，_getUserId() 返回 null
  // 导致 supabase query eq('user_id', null) 查询其他未登录用户的历史记录。
  // 虽然 RLS 大概率阻止匿名 SELECT，但不应依赖 RLS 作为唯一防线。
  const userId = _getUserId()
  let remote: HistoryVersion[] = []
  if (userId) {
    try {
      const { data, error } = await dbFrom('data_history')
        .select('id, data, created_at').eq('user_id', userId).eq('item_id', itemId)
        .order('created_at', { ascending: false }).limit(max)
      if (error) {
        console.warn('[history] fetch remote history failed:', error)
      } else {
        remote = (data as HistoryVersion[]) || []
      }
    } catch (e) {
      console.warn('[history] fetch remote history failed:', e)
    }
  }

  // H4：云端 data_history 已对 E2E 启用项的敏感字段加密（见 useCloudSync._pushFromQueue
  // historyItems 构造处）。HistoryPanel 的 diffVersions 会渲染 data 的 username/notes，
  // 若不解密历史面板会显示密文乱码、diff 无意义。E2E 启用且解锁时按 itemId 类型揭密
  // 云端版本 data；本地历史本就明文存，无需解密。失败则保留原密文态（不阻断列出版本）。
  if (remote.length) {
    const e2e = useE2ECipher()
    if (e2e.isE2EEnabled.value && e2e.isUnlocked.value) {
      const ds = useDataStore()
      const type: EntityType = ds.groupMap[itemId] ? 'group' : 'bookmark'
      for (const v of remote) {
        if (v.data && typeof v.data === 'object') {
          try { v.data = await e2e.decryptItem(type, v.data as Record<string, unknown>) }
          catch { /* 保留原密文态 */ }
        }
      }
    }
  }

  // 合并去重：相同 created_at 保留云端（云端时序权威）
  const seen = new Set<string>()
  const merged: HistoryVersion[] = []
  for (const v of remote) {
    seen.add(v.created_at)
    merged.push(v)
  }
  for (const v of local) {
    if (!seen.has(v.created_at)) merged.push(v)
  }
  // 缺陷10：ISO 时间戳走字典序（定长格式字典序等价时间序），避免 localeCompare
  // 在不同端 ICU/语言规则下排序不一致导致版本顺序漂移。
  merged.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0))
  return merged.slice(0, max)
}

/** 恢复到历史版本：先查本地，未命中再查云端 */
export async function restoreFromHistory(historyId: number, itemId: string, itemType: 'bookmark' | 'group'): Promise<boolean> {
  let histData: Record<string, unknown> | null = inPrivateSpace()
    ? (await readVaultHistory(itemId)).find(v => v.id === historyId)?.data ?? null
    : await getLocalHistoryVersion(itemId, historyId)

  if (!histData) {
    const userId = _getUserId()
    if (!userId) return false
    try {
      const { data, error } = await dbFrom('data_history')
        .select('data').eq('id', historyId).eq('user_id', userId).single()
      if (error || !data) { console.warn('[history] fetch version failed:', error); return false }
      histData = data.data as Record<string, unknown>
    } catch (e) {
      console.warn('[history] fetch version failed:', e)
      return false
    }
  }

  const ds = useDataStore()

  // H4：历史快照在 E2E 启用时已对敏感字段加密（见 useCloudSync._pushFromQueue 构造
  // historyItems 处），restore 读出的 histData.username/notes 等可能是三段密文。直接赋值
  // 会让 store 写入密文态、UI 显示乱码。E2E 启用且已解锁时先 decryptItem 揭密再赋值；
  // 未解锁/未启用时 decryptItem 透传原文（明文历史无密文字段），无影响。
  const e2e = useE2ECipher()
  const e2eType: EntityType = itemType  // 'bookmark' | 'group' 同 EntityType 子集
  const plain: Record<string, unknown> = { ...((e2e.isE2EEnabled.value && e2e.isUnlocked.value)
    ? await e2e.decryptItem(e2eType, histData as Record<string, unknown>).catch(() => histData)
    : histData) }

  // 云端补过加密的历史里密码是三段串，还原成本地用的对象
  if (typeof plain.password === 'string') plain.password = _parseRemotePassword(plain.password)

  // 已软删的条目不能直接 restore——updateGroup/updateBookmark 只改字段不清 deletedAt，
  // return true 误报成功但用户看不到恢复结果（组/书签仍在回收站）。
  // 场景：编辑组 → _saveLocalHistory 防抖 500ms → 用户在 500ms 内删组 → timer fire
  // 仍写历史 → HistoryPanel 列出已删组的历史 → 点 restore → 误报。
  if (itemType === 'group') {
    const g = ds.groupMap[itemId]
    if (!g || g.deletedAt) return false
  } else {
    const b = ds.bookmarkMap[itemId]
    if (!b || b.deletedAt) return false
  }

  // 历史里的密文用现在的钥匙打不开（很早以前改过主密码等）：保留当前值，不能把能用的换成打不开的
  const cur = (itemType === 'group' ? ds.groupMap[itemId] : ds.bookmarkMap[itemId]) as unknown as Record<string, unknown>
  const key = useE2EStore().cryptoKey as CryptoKey | null
  if (key && await isUnreadablePassword(plain.password as Bookmark['password'], key)) plain.password = cur.password
  for (const f of ['title', 'url', 'username', 'notes', 'name']) {
    if (typeof plain[f] === 'string' && isThreePartCipher(plain[f])) plain[f] = cur[f]
  }

  if (itemType === 'bookmark') {
    const rawPid = plain.parentId as string | null
    const safeParentId = (rawPid && rawPid !== itemId && ds.bookmarkMap[rawPid] && !ds.bookmarkMap[rawPid].deletedAt) ? rawPid : null
    ds.updateBookmark(itemId, {
      title: (plain.title as string) || '',
      url: (plain.url as string) || '',
      username: (plain.username as string) ?? '',
      password: (plain.password as Bookmark['password']) ?? '',
      notes: (plain.notes as string) ?? '',
      icon: (plain.icon as string) ?? '',
      categoryId: (plain.categoryId as string) || ds.bookmarkMap[itemId]?.categoryId || CAT_UNCATEGORIZED,
      parentId: safeParentId,
      order: (plain.order as number) ?? 0,
      useCount: (plain.useCount as number) ?? 0,
      attributes: (plain.attributes as Record<string, boolean>) || {},
      isExpanded: !!plain.isExpanded,
      // pinnedAt 复原：语义 A「恢复历史版本整套回滚含置顶态」。'pinnedAt' in plain 判老快照
      // schema 兼容（togglePin 加之前的历史快照无 pinnedAt 字段 → 不传 key，spread 保留 prev.pinnedAt
      // 不误取消置顶；含 pinnedAt 的快照恢复其值并进 _trackChange → 云同步 partial 推 pinned_at 列）。
      ...('pinnedAt' in plain ? { pinnedAt: plain.pinnedAt as number | undefined } : {}),
    })
  } else {
    // bookmarkIds 过滤掉已删书签——历史快照里的 bookmarkIds 引用了之后被删除的书签 id。
    // 原样保留会让组引用悬空 id（bookmarkMap 含软删项，必须显式排除 deletedAt）。
    // 对齐 useUndo.restoreSnapshot 的过滤策略。
    const filteredIds = (plain.bookmarkIds as string[] || []).filter(bid => {
      const bm = ds.bookmarkMap[bid]
      return !!bm && !bm.deletedAt
    })
    ds.updateGroup(itemId, {
      name: (plain.name as string) || '',
      categoryId: (plain.categoryId as string) || ds.groupMap[itemId]?.categoryId || CAT_UNCATEGORIZED,
      icon: (plain.icon as string) ?? '',
      order: (plain.order as number) ?? 0,
      isExpanded: !!plain.isExpanded,
      attributes: (plain.attributes as Record<string, boolean>) || {},
      bookmarkIds: filteredIds,
      notes: (plain.notes as string) ?? '',
      useCount: (plain.useCount as number) ?? 0,
      // pinnedAt 复原（同 bookmark 分支语义 A + 老快照兼容）
      ...('pinnedAt' in plain ? { pinnedAt: plain.pinnedAt as number | undefined } : {}),
    })
    // 同步 TipTap 编辑器内容（若该组编辑器仍挂载）：
    // GroupEditor 只在 onMounted 时读一次 group.notes，之后无 watch → setContent 逻辑，
    // 不显式 setContent 的话编辑器仍显示 restore 前的旧内容，随后用户敲字触发
    // syncToStore 用「旧内容 + 新字符」覆盖刚 restore 的 notes → restore 被静默抹掉。
    // G1-003：与 useUndo.restoreSnapshot / useSyncRealtime 远端写回同口径走 silentSetContent。
    // 否则 plain setContent 触发 onUpdate → syncToStore → ds.updateGroup 二次调用，
    // 复用第 1 次 updateGroup 调度的 _saveLocalHistory 防抖 timer，但 _histDebounceData[id]
    // 被第 2 次调用（state 已是 restore 后版本）无条件覆盖 → timer fire 落盘的「变更前快照」
    // 实为 restore 后版本（= 当前值）→ HistoryPanel 多一条指向当前版本的伪记录，pre-restore
    // 版本被覆盖丢失 → 用户失去回退到恢复前状态的能力。silent 短路 onUpdate 不触发 syncToStore，
    // _saveLocalHistory 只被第 1 次调用一次（记 pre-restore 即真正有意义的变更前快照）。
    EditorManager.silentSetContent(itemId, plain.notes as string || '')
  }
  saveAppData()
  return true
}

// 兼容 storage 层类型导出
export type { LocalHistoryVersion }
