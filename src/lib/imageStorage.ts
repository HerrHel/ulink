/**
 * imageStorage.ts — 组笔记图片存储封装（CloudBase pgstore）
 *
 * public bucket `group-images`，路径 `{userId}/{groupId}/{filename}`。
 * notes 里只存 public URL，不塞 base64；本模块提供上传/删除/路径提取/按组清理。
 * 所有操作前先判登录态，未登录（或后端未配置）静默跳过，不抛错。
 *
 * - CloudBase js-sdk 的 storage 是 upload(path, body, opts) → {data,error}、remove(paths)、
 *   list(prefix, opts) 形态；getPublicUrl 是 **async**。
 * - 公开 URL 路径形如 `/object/public/group-images/<path>`（历史 Supabase 同构）→ PUBLIC_PATH_RE 通用。
 *
 * 2026-11-29（Supabase 退役 P3-e，docs/SUPABASE_RETIREMENT.md）：删除 Supabase Storage 分支。
 * 旧 Supabase 图片 URL 的识别保留为一条通用正则（不再读 VITE_SUPABASE_URL）：编辑器只把
 * isGroupImageUrl 放行的 <img> 解析成图片节点，删掉识别会让「从未同步过的纯本地旧笔记」
 * 在下次编辑时静默丢图。云端审计（notes / data_history）为 0 行，但本地数据无法审计。
 */
import { getCbStorage, getCbAuth, ensureCbReady, isCloudBaseConfigured } from './cloudbase.js'
import { newId } from './newId.js'

export const GROUP_IMAGES_BUCKET = 'group-images'

/** CloudBase pgstore 公开前缀（实测形态；前端运行时按 envId 组装） */
export const CB_GROUP_IMAGES_PUBLIC_PREFIX = (() => {
  const envId = (import.meta.env.VITE_CLOUDBASE_ENV_ID as string | undefined) || ''
  return envId ? `https://${envId}.api.tcloudbasegateway.com/v1/storages/object/public/group-images/` : ''
})()

/** 历史 Supabase Storage 的本 bucket 公开 URL（只读兼容，见文件头） */
const LEGACY_SUPABASE_IMAGE_RE = /^https:\/\/[a-z0-9]+\.supabase\.co\/storage\/v1\/object\/public\/group-images\//

/** 白名单：CloudBase 公开 URL 与历史 Supabase 公开 URL 均放行 */
export function isGroupImageUrl(src: string): boolean {
  if (!src) return false
  if (CB_GROUP_IMAGES_PUBLIC_PREFIX && src.startsWith(CB_GROUP_IMAGES_PUBLIC_PREFIX)) return true
  return LEGACY_SUPABASE_IMAGE_RE.test(src)
}

/** 匹配 public URL 中 bucket 后的对象路径（两侧路径同构：/object/public/group-images/<path>） */
const PUBLIC_PATH_RE = /\/object\/public\/group-images\/([^"'\s>]+)/g

export function groupImagePath(userId: string, groupId: string, filename: string): string {
  return `${userId}/${groupId}/${filename}`
}

/** 原名可读部分的最大字符数（按码点计，防对象路径过长） */
const MAX_BASE_CHARS = 40

/**
 * 给上传文件名加唯一后缀：`image.webp` → `image-<时间戳+随机>.webp`。
 * 粘贴截图的 File.name 固定为 image.png（压缩后 image.webp），同一笔记多次粘贴
 * 若直接拼路径会撞名（upload 是 upsert:false → 第二张失败）；从文件管理器复制的
 * 同名图片同理。保留原名（去路径、截断）便于在存储后台辨认。
 */
export function uniqueImageFilename(filename: string): string {
  const clean = (filename || '').split(/[\\/]/).pop() || ''
  const m = clean.match(/^(.*?)(\.[A-Za-z0-9]+)?$/)
  const base = Array.from((m?.[1] || '').trim()).slice(0, MAX_BASE_CHARS).join('') || 'image'
  const ext = m?.[2] ? m[2].toLowerCase() : ''
  return `${base}-${newId('')}${ext}`
}

type StorageResult<T = unknown> = { data?: T; error?: unknown; items?: Array<{ name: string }> } | null | undefined

/**
 * 图片桶的最小接口（CloudBase 存储适配层）。
 * list 可能包一层 items、getPublicUrl 可能同步也可能异步，按最宽形态声明，读取处做形状判断。
 */
interface ImageBucket {
  upload(path: string, body: Blob, opts: { contentType: string; upsert: boolean }): Promise<{ error?: unknown }>
  remove(paths: string[]): Promise<{ error?: unknown }>
  list(prefix: string, opts: { limit: number }): Promise<StorageResult<Array<{ name: string }> | { items?: Array<{ name: string }> }>>
  getPublicUrl(path: string): StorageResult<{ publicUrl?: string }> | Promise<StorageResult<{ publicUrl?: string }>>
}

/** 存储句柄；未配置或 SDK 加载失败时为 null */
async function storageFrom(): Promise<ImageBucket | null> {
  if (!isCloudBaseConfigured) return null
  try {
    return (await getCbStorage(GROUP_IMAGES_BUCKET)) as ImageBucket | null
  } catch {
    return null
  }
}

/** 由对象路径生成 public URL（仅在上传成功、有真实句柄时调用） */
export async function publicImageUrl(path: string): Promise<string> {
  const st = await storageFrom()
  if (!st) return ''
  const res = await Promise.resolve(st.getPublicUrl(path))
  return res?.data?.publicUrl || ''
}

/** 上传图片对象，返回 public URL；失败返回 null。文件名会自动加唯一后缀防撞名。 */
export async function uploadGroupImage(
  userId: string,
  groupId: string,
  blob: Blob,
  filename: string,
): Promise<string | null> {
  const st = await storageFrom()
  if (!st) return null
  const path = groupImagePath(userId, groupId, uniqueImageFilename(filename))
  const { error } = await st.upload(path, blob, {
    contentType: blob.type || 'application/octet-stream',
    upsert: false,
  })
  if (error) {
    console.warn('[image] upload failed:', (error as Error).message)
    return null
  }
  return (await publicImageUrl(path)) || null
}

/** 从 notes HTML 提取本 bucket 内的对象路径（用于删除清理） */
export function extractGroupImagePaths(notesHtml: string): string[] {
  if (!notesHtml) return []
  const out: string[] = []
  const re = new RegExp(PUBLIC_PATH_RE.source, 'g')
  let m: RegExpExecArray | null
  while ((m = re.exec(notesHtml)) !== null) {
    try { out.push(decodeURIComponent(m[1])) } catch { out.push(m[1]) }
  }
  return out
}

/** 删除一批对象（去重 + 过滤空） */
export async function deleteImagePaths(paths: string[]): Promise<void> {
  const st = await storageFrom()
  if (!st) return
  const unique = [...new Set(paths.filter(Boolean))]
  if (!unique.length) return
  const { error } = await st.remove(unique)
  if (error) console.warn('[image] delete failed:', (error as Error).message)
}

/** 删除某个组目录下的全部对象（按前缀 list + remove） */
export async function deleteGroupImagePrefix(userId: string, groupId: string): Promise<void> {
  const st = await storageFrom()
  if (!st) return
  const prefix = `${userId}/${groupId}/`
  const res = await st.list(prefix, { limit: 200 }).catch(() => null)
  if (!res || res.error) return
  // 可能是 {data: FileObject[]}，CloudBase neo 面也可能包一层 items——两种形状都认
  const entries: Array<{ name: string }> = Array.isArray(res.data)
    ? res.data
    : (res.data?.items || res.items || [])
  const paths = entries.map((f: { name: string }) => prefix + f.name)
  await deleteImagePaths(paths)
}

/** 当前登录用户 id；未登录返回 null */
async function getUserId(): Promise<string | null> {
  const st = await storageFrom()
  if (!st) return null
  try {
    await ensureCbReady()
    const auth = getCbAuth() as { getSession?: () => Promise<{ data?: { session?: { user?: { id?: string } } } }> } | null
    const res = await auth?.getSession?.()
    return res?.data?.session?.user?.id ?? null
  } catch {
    return null
  }
}

/**
 * 组彻底删除时的云端图片清理（fire-and-forget）：
 * ① 按 notes 里引用到的对象路径删除（精确）② 再按 userId/groupId 前缀清空兜底。
 */
export async function cleanupGroupImagesOnDelete(groupId: string, notesHtml: string): Promise<void> {
  const userId = await getUserId()
  if (!userId) return
  await deleteImagePaths(extractGroupImagePaths(notesHtml))
  await deleteGroupImagePrefix(userId, groupId)
}
