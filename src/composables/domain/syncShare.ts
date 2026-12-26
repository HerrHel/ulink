/**
 * syncShare — 公开分享远端 IO（与队列同步解耦）
 *
 * setGroupPublic / fetchPublicGroup / upsertPublicCategoryShare / fetchPublicCategory
 * 不经 SyncRemotePort，直接 supabase。
 */
import { reactive } from 'vue'
import { dbFrom, dbRpc } from '../../lib/dbApi.js'
import { useDataStore } from '../../stores/data.js'
import { saveAppData } from '../../stores/app.js'
import { SHARE_RPC_TIMEOUT_MS } from '../../config/constants.js'
import type { Bookmark, Category, SiblingGroup } from '../../types.js'
import {
  fromRemoteBookmark, fromRemoteGroup,
  type RemoteBookmarkRow, type RemoteGroupRow,
} from './useSyncMapping.js'
import { _getUserId } from './useSyncHistory.js'
import { isValidShareGroupId } from '../../utils.js'
import { SHARE_BASE } from '../../config/urls.js'

export async function setGroupPublic(gid: string, isPublic: boolean): Promise<boolean> {
  const userId = _getUserId()
  if (!userId) return false
  const ds = useDataStore()
  if (!ds.groupMap[gid]) return false
  // 先写云端、成功了才改本地：界面显示的分享状态必须是云端的真实状态
  try {
    const { error } = await dbFrom('sibling_groups')
      .update({ is_public: isPublic }).eq('id', gid).eq('user_id', userId)
    if (error) { console.warn('[share] setGroupPublic failed:', error); return false }
    // 云端没有这一行（还没同步上去）或库端触发器拒绝（账号被封禁）时，更新不报错但并没有公开
    if (isPublic && !(await _confirmPublic(gid, userId))) return false
    ds.updateGroup(gid, { isPublic })
    saveAppData()
    // 公开后立刻取到本组的分享 key，调用方随即要拼链接（key 永久不变，缓存一次即可）
    if (isPublic) await resolveGroupShareKey(gid)
    return true
  } catch (err) {
    console.warn('[share] setGroupPublic error:', err)
    return false
  }
}

/**
 * 公开后读回库里的 is_public：读到 false 或根本没有这一行都算没公开；
 * 读回失败（网络）不推翻刚成功的写入。
 */
async function _confirmPublic(gid: string, userId: string): Promise<boolean> {
  try {
    const { data, error } = await dbFrom('sibling_groups')
      .select('is_public')
      .eq('id', gid)
      .eq('user_id', userId)
      .maybeSingle()
    if (error) return true
    return !!data && (data as { is_public?: boolean }).is_public !== false
  } catch {
    return true
  }
}

// ── 组分享 key（20261208000005，审计 F-02 残余）──
// 链接段 /s/<key> 不再等于组 id：库端永久登记表 group_share_keys 把 key 映射到 (账号, 组)。
// 绝大多数组的 key 就是组 id（存量链接不变）；同 id 已被别人登记过（如种子组 sg_welcome）时是
// 「<组 id>-<10 位随机>」。key 一经登记永不变化，所以本地按组 id 缓存即可。

const _groupShareKeys = reactive<Record<string, string>>({})

/** 组分享链接：有 key 用 key；尚未取到（旧后端 / 网络失败 / 云端还没公开）回退组 id */
export function groupShareUrl(gid: string): string {
  return `${SHARE_BASE}/${_groupShareKeys[gid] || gid}`
}

/** 拉取本人全部组分享 key 填进缓存；成功返回 true */
export async function loadMyGroupShareKeys(): Promise<boolean> {
  if (!_getUserId()) return false
  try {
    const { data, error } = await dbRpc('get_my_group_share_keys')
    if (error || !Array.isArray(data)) {
      if (error) console.warn('[share] get_my_group_share_keys failed:', error)
      return false
    }
    for (const row of data as Array<{ group_id?: unknown; share_key?: unknown }>) {
      const gid = row?.group_id
      const key = row?.share_key
      if (typeof gid === 'string' && gid && typeof key === 'string' && isValidShareGroupId(key)) {
        _groupShareKeys[gid] = key
      }
    }
    return true
  } catch (err) {
    console.warn('[share] get_my_group_share_keys error:', err)
    return false
  }
}

/** 取某组的分享 key：缓存未命中时拉一次；仍取不到回退组 id */
export async function resolveGroupShareKey(gid: string): Promise<string> {
  if (!_groupShareKeys[gid]) await loadMyGroupShareKeys()
  return _groupShareKeys[gid] || gid
}

/** 仅测试用：清空 key 缓存 */
export function _resetGroupShareKeysForTest(): void {
  for (const k of Object.keys(_groupShareKeys)) delete _groupShareKeys[k]
}

/** 把 RPC / share-ssr 返回的 { group, bookmarks } 转成本地模型（两条取数路径共用） */
/** 分享里用到的标签名（编号 → 名称） */
export interface SharedAttributeDef { id: string; name: string }
export type PublicGroupData = { group: SiblingGroup; bookmarks: Bookmark[]; attributeDefs?: SharedAttributeDef[] }

export function parseAttributeDefs(raw: unknown): SharedAttributeDef[] {
  return (Array.isArray(raw) ? raw : []).filter(
    (d): d is SharedAttributeDef => typeof d?.id === 'string' && typeof d?.name === 'string' && !!d.id && !!d.name,
  )
}

function _parsePublicGroupPayload(data: unknown): PublicGroupData | null {
  const payload = data as { group?: RemoteGroupRow; bookmarks?: RemoteBookmarkRow[]; attribute_defs?: unknown } | null
  if (!payload || !payload.group) return null
  const group = fromRemoteGroup(payload.group)
  if (!group) return null
  const bookmarks = (payload.bookmarks || [])
    .map(fromRemoteBookmark)
    .filter(Boolean)
    .map(b => ({ ...b!, username: '', password: '' })) as Bookmark[]
  const attributeDefs = parseAttributeDefs(payload.attribute_defs)
  return attributeDefs.length ? { group, bookmarks, attributeDefs } : { group, bookmarks }
}

/**
 * 设了访问密码的组：get_public_group RPC 一律不返回它（防绕过密码）。访客在分享页 /s/<gid>
 * 输对密码后，浏览器持有 share-ssr 下发的验密票据 cookie（HttpOnly、Path=/），
 * 同源请求 /s/<gid>/data 会自动带上，由 share-ssr 验票后返回内容。
 * 只在同源（生产 ulink.ren）时有意义；开发环境 / 跨源直接跳过。
 */
async function _fetchUnlockedGroup(gid: string): Promise<PublicGroupData | null> {
  if (typeof window === 'undefined' || typeof fetch !== 'function') return null
  let shareOrigin = ''
  try { shareOrigin = new URL(SHARE_BASE).origin } catch { return null }
  if (window.location.origin !== shareOrigin) return null
  try {
    const res = await fetch(`/s/${encodeURIComponent(gid)}/data`, {
      credentials: 'same-origin',
      headers: { Accept: 'application/json' },
    })
    if (!res.ok || !(res.headers.get('content-type') || '').includes('application/json')) return null
    return _parsePublicGroupPayload(await res.json())
  } catch (err) {
    console.warn('[share] unlocked group fetch failed:', err)
    return null
  }
}

export async function fetchPublicGroup(
  gid: string,
): Promise<PublicGroupData | null> {
  if (!isValidShareGroupId(gid)) return null
  // D2：RPC 调用加 fetch 超时，避免后端挂起时一直转圈。该版本 supabase-js 的 rpc 便捷方法
  // 不在类型/运行时转发 AbortSignal，故用 Promise.race：超时即 reject 明确错误，由外层
  // ShareView 捕获并提示「重试」；底层请求会被丢弃、不阻塞界面（无 as any）。
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('请求超时，请稍后重试')), SHARE_RPC_TIMEOUT_MS)
  })
  try {
    const result = await Promise.race([
      (async () => {
        const { data, error } = await dbRpc('get_public_group', { p_gid: gid })
        if (error) console.warn('[share] get_public_group failed:', error)
        const parsed = error ? null : _parsePublicGroupPayload(data)
        if (parsed) return parsed
        // RPC 拿不到：可能是设了访问密码的组 → 凭分享页下发的验密票据走 share-ssr 再试一次
        return await _fetchUnlockedGroup(gid)
      })(),
      timeout,
    ])
    return result
  } finally {
    if (timer) clearTimeout(timer)
  }
}

// ── 分类级公开分享（025：public_category_shares 表 + RPC）──

export interface PublicCategoryData {
  category: Category
  groups: SiblingGroup[]
  bookmarks: Bookmark[]
  attributeDefs?: SharedAttributeDef[]
}

/** 分享 id 路由前缀（detectShareRoute 编码用）：`cat:<share_id>` → 分类分享 */
export const CATEGORY_SHARE_PREFIX = 'cat:'

/** 分类分享链接路径段前缀：/s/c/<share_id>（SSR 函数 functions/s/c/[sid].ts） */
export const CATEGORY_SHARE_PATH = 'c'

/**
 * 幂等创建/复用分类分享记录，返回 /s/c/<share_id> 的 share_id。
 * 未登录（无 user）返回 null，由调用方提示登录。分享是「引用」——后续该分类下
 * 书签/组的变化会自动反映到分享页（热更新），无需重新分享。
 */
export async function upsertPublicCategoryShare(categoryId: string): Promise<string | null> {
  const userId = _getUserId()
  if (!userId || !categoryId) return null
  try {
    const { data, error } = await dbRpc('upsert_public_category_share', { p_category_id: categoryId })
    if (error) { console.warn('[share] upsert_public_category_share failed:', error); return null }
    return (typeof data === 'string' && data) ? data : null
  } catch (err) {
    console.warn('[share] upsert_public_category_share error:', err)
    return null
  }
}

/** 拉取分类分享数据（实时读库 → 热更新；RPC 已列级隔离剔除 username/password/user_id） */
export async function fetchPublicCategory(shareId: string): Promise<PublicCategoryData | null> {
  if (!shareId || !isValidShareGroupId(shareId)) return null
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error('请求超时，请稍后重试')), SHARE_RPC_TIMEOUT_MS)
  })
  try {
    const result = await Promise.race([
      (async () => {
        const { data, error } = await dbRpc('get_public_category', { p_share_id: shareId })
        if (error || data == null) {
          if (error) console.warn('[share] get_public_category failed:', error)
          return null
        }
        const payload = data as {
          category?: { id: string; name: string; icon?: string; color?: string }
          groups?: RemoteGroupRow[]
          bookmarks?: RemoteBookmarkRow[]
          attribute_defs?: unknown
        }
        if (!payload.category) return null
        const category: Category = {
          id: payload.category.id,
          name: payload.category.name,
          icon: payload.category.icon || '',
          color: payload.category.color || '',
          order: 0,
        }
        const groups = (payload.groups || [])
          .map(fromRemoteGroup)
          .filter((g): g is SiblingGroup => !!g)
        const bookmarks = (payload.bookmarks || [])
          .map(fromRemoteBookmark)
          .filter((b): b is Bookmark => !!b)
          .map(b => ({ ...b, username: '', password: '' }))
        const attributeDefs = parseAttributeDefs(payload.attribute_defs)
        return attributeDefs.length ? { category, groups, bookmarks, attributeDefs } : { category, groups, bookmarks }
      })(),
      timeout,
    ])
    return result
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 查询当前用户某分类的公开 share_id（未登录或未公开返回 null） */
export async function getCategoryShareId(categoryId: string): Promise<string | null> {
  const userId = _getUserId()
  if (!userId || !categoryId) return null
  try {
    const { data, error } = await dbFrom('public_category_shares')
      .select('id, disabled_at')
      .eq('category_id', categoryId)
      .eq('user_id', userId)
      .maybeSingle()
    if (error || !data) return null
    // 停用的记录（分类进过回收站）不算公开，重新开启时沿用原链接
    const row = data as { id: string; disabled_at?: string | null }
    return row.disabled_at ? null : row.id || null
  } catch (err) {
    console.warn('[share] getCategoryShareId error:', err)
    return null
  }
}

/** 取消分类公开分享：从 public_category_shares 表中删除当前用户的对应记录 */
export async function deletePublicCategoryShare(categoryId: string): Promise<boolean> {
  const userId = _getUserId()
  if (!userId || !categoryId) return false
  try {
    const { error } = await dbFrom('public_category_shares')
      .delete()
      .eq('category_id', categoryId)
      .eq('user_id', userId)
    if (error) {
      console.warn('[share] deletePublicCategoryShare failed:', error)
      return false
    }
    return true
  } catch (err) {
    console.warn('[share] deletePublicCategoryShare error:', err)
    return false
  }
}

/** 拉取当前登录用户所有公开分享的分类记录 */
export async function fetchUserCategoryShares(): Promise<Array<{ id: string; category_id: string }>> {
  const userId = _getUserId()
  if (!userId) return []
  try {
    const { data, error } = await dbFrom('public_category_shares')
      .select('id, category_id, disabled_at')
      .eq('user_id', userId)
    if (error || !data) return []
    return (data as Array<{ id: string; category_id: string; disabled_at?: string | null }>)
      .filter(r => !r.disabled_at)
      .map(({ id, category_id }) => ({ id, category_id }))
  } catch (err) {
    console.warn('[share] fetchUserCategoryShares error:', err)
    return []
  }
}

/** 删除当前登录用户名下的所有分类分享记录 */
export async function deleteAllPublicCategoryShares(): Promise<boolean> {
  const userId = _getUserId()
  if (!userId) return false
  try {
    const { error } = await dbFrom('public_category_shares')
      .delete()
      .eq('user_id', userId)
    if (error) {
      console.warn('[share] deleteAllPublicCategoryShares failed:', error)
      return false
    }
    return true
  } catch (err) {
    console.warn('[share] deleteAllPublicCategoryShares error:', err)
    return false
  }
}

/** 近 30 天的访问与保存次数，键为 `g:<链接段>` / `c:<分享 id>`；取不到返回空表 */
export async function fetchMyShareStats(): Promise<Record<string, { views: number; saves: number }>> {
  const out: Record<string, { views: number; saves: number }> = {}
  if (!_getUserId()) return out
  try {
    const { data, error } = await dbRpc('get_my_share_stats', { p_days: 30 })
    if (error || !Array.isArray(data)) return out
    for (const row of data as Array<{ share_kind: string; share_id: string; event: string; total: number | string }>) {
      const item = (out[`${row.share_kind}:${row.share_id}`] ||= { views: 0, saves: 0 })
      if (row.event === 'view') item.views += Number(row.total) || 0
      else if (row.event === 'fork') item.saves += Number(row.total) || 0
    }
  } catch (err) {
    console.warn('[share] fetchMyShareStats error:', err)
  }
  return out
}

/** 一键停止当前用户所有公开分享（包括所有公开组与公开分类） */
export async function stopAllUserShares(): Promise<boolean> {
  const userId = _getUserId()
  if (!userId) return false
  const ds = useDataStore()
  let allOk = true
  // 1. 关闭公开组：按云端的实际状态整批关（含回收站里的、别的设备刚开而本机还没同步到的）
  try {
    const { error } = await dbFrom('sibling_groups')
      .update({ is_public: false }).eq('user_id', userId).eq('is_public', true)
    if (error) {
      console.warn('[share] stopAllUserShares groups failed:', error)
      allOk = false
    } else {
      for (const g of ds.siblingGroups.filter(x => x.isPublic)) ds.updateGroup(g.id, { isPublic: false })
      saveAppData()
    }
  } catch (err) {
    console.warn('[share] stopAllUserShares groups error:', err)
    allOk = false
  }
  // 2. 清空所有公开分类
  const catOk = await deleteAllPublicCategoryShares()
  if (!catOk) allOk = false
  return allOk
}
