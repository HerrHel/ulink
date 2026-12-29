import type { Bookmark } from '../types.js'
import { isThreePartCipher } from '../crypto.js'

/**
 * bookmarkDedup.ts — 书签 URL 去重与父子层级关系判定纯函数（从 composables/domain/useBookmark.ts 抽取）
 *
 * 包含：
 * 1. URL 后缀变体判定（「同一页」判定见 samePage.ts）
 * 2. 智能识别最匹配的父级书签（子网站 / 子页面识别）
 *
 * 无副作用、无 store / Vue 依赖，便于单测直测。
 */

// 同一条记录在输入与保存时会反复参与比对。按对象弱引用，改址后立即重新解析。
const parsed = new WeakMap<Bookmark, { raw: string; url: URL | null }>()
const PARSE_LIMIT = 2048
function bookmarkUrl(b: Bookmark, remember: boolean): URL | null {
  const raw = b.url
  const prior = parsed.get(b)
  if (prior && prior.raw === raw) return prior.url
  let url: URL | null = null
  try { url = new URL(raw) } catch { /* 非绝对网址不参与后缀判断 */ }
  if (remember && raw.length <= 2048) parsed.set(b, { raw, url })
  return url
}

/** 从现有书签列表中智能检测最匹配的父级书签（子网站 / 子页面识别）
 *
 * 识别规则：
 * 1. 只有顶层书签（!b.parentId）且未软删除（!b.deletedAt）可作为父级候选
 * 2. 排除指定 ID（如当前编辑书签自身，避免自挂为父）
 * 3. 优先级 1（同主机名子路径）：如现有 https://github.com，新输入 https://github.com/vuejs/core；若有多个子路径，最长匹配前缀优先
 * 4. 优先级 2（子域名归属）：如现有 https://docker.com，新输入 https://docs.docker.com 或 https://hub.docker.com
 *
 * @param newUrlInput 用户输入的新书签 URL
 * @param bookmarks 现有全量书签列表
 * @param excludeId 排除的书签 ID
 */
export function findBestParentBookmark(
  newUrlInput: string,
  bookmarks: Bookmark[],
  excludeId?: string
): Bookmark | null {
  if (!newUrlInput || isThreePartCipher(newUrlInput.trim()) || newUrlInput.trim().length < 4) return null
  let newUrl: URL
  try {
    const raw = newUrlInput.trim()
    newUrl = new URL(raw.startsWith('http') ? raw : 'https://' + raw)
  } catch {
    return null
  }

  const newHost = newUrl.hostname.toLowerCase()
  const newPath = newUrl.pathname.replace(/\/+$/, '')
  const newFull = newUrl.href

  let bestParent: Bookmark | null = null
  let bestScore = 0

  for (const b of bookmarks) {
    if (b.parentId || b.deletedAt || b.id === excludeId || !b.url || isThreePartCipher(b.url)) continue
    let existUrl: URL
    try {
      const raw = b.url.trim()
      if (raw.startsWith('http')) {
        const cached = bookmarkUrl(b, bookmarks.length <= PARSE_LIMIT)
        if (!cached) continue
        existUrl = cached
      } else existUrl = new URL('https://' + raw)
    } catch {
      continue
    }

    const existHost = existUrl.hostname.toLowerCase()
    const existPath = existUrl.pathname.replace(/\/+$/, '')

    // 完全重复跳过（非父子关系）
    if (existUrl.href === newFull || (existHost === newHost && existPath === newPath && !newUrl.search && !newUrl.hash)) {
      continue
    }

    let score = 0

    // 1. 同主机名下的子路径关系（最强关系）
    if (existHost === newHost) {
      if (!existPath || existPath === '') {
        if (newPath && newPath !== '') {
          score = 100
        }
      } else if (newPath.startsWith(existPath)) {
        const nextChar = newPath.slice(existPath.length).charAt(0)
        if (nextChar === '' || nextChar === '/') {
          score = 150 + existPath.length
        }
      }
    }

    // 2. 子域名与主站/根域名关系（例如 docs.docker.com -> docker.com）
    if (score === 0) {
      const cleanExistHost = existHost.replace(/^www\./, '')
      const cleanNewHost = newHost.replace(/^www\./, '')

      if (cleanNewHost !== cleanExistHost && cleanNewHost.endsWith('.' + cleanExistHost)) {
        if (!existPath || existPath === '') {
          score = 80
        }
      }
    }

    if (score > bestScore) {
      bestScore = score
      bestParent = b
    }
  }

  return bestParent
}

/**
 * 检测两个URL是否是后缀变体关系
 * 例如：
 * - https://example.com 和 https://example.com/page
 * - https://example.com/ 和 https://example.com/page
 * 返回true表示newUrl是existingUrl的后缀变体
 */
export function isUrlSuffixVariant(existingUrl: string, newUrl: string): boolean {
  try {
    return isSuffix(new URL(existingUrl), new URL(newUrl))
  } catch {
    return false
  }
}

export function suffixMatcher(input: string, count: number): (b: Bookmark) => boolean {
  try {
    const target = new URL(input)
    return b => {
      const existing = bookmarkUrl(b, count <= PARSE_LIMIT)
      return !!existing && isSuffix(existing, target)
    }
  } catch {
    return () => false
  }
}

function isSuffix(existing: URL, target: URL): boolean {
  if (existing.hostname !== target.hostname || existing.protocol !== target.protocol) return false
  const path = existing.pathname.replace(/^\//, '')
  if (!path || path === '/') return true
  const next = target.pathname.replace(/^\//, '')
  return next === path || next.startsWith(path + '/')
}
