/**
 * search.ts — Fuse.js 模糊搜索 + 拼音支持
 * 提供书签和组的统一搜索能力，替换原 data.ts 中的暴力 includes 匹配。
 *
 * PERF-5：fuse.js / pinyin-pro 动态 import，不进首包；未就绪时用 includes 降级。
 */
import { shallowRef } from 'vue'
import type { Bookmark, SiblingGroup, CustomAttribute } from '../types.js'
import { isThreePartCipher } from '../crypto.js'
import type { searchSemanticBookmarks as SemanticFn } from './ai/semanticSearch.js'
import { t } from '../i18n/index.js'
import { largeScaleSearch } from './searchClient.js'
import type { SearchHit } from './searchCore/types.js'
import type * as FuseLib from './searchFuse.js'

/**
 * E2E 锁定态遗留密文不进搜索索引 / 不参与匹配：encryptItem 加密整字段 → 整串三段
 * salt.iv.data 密文，过滤为空，与 displayText 展示语义一致。否则锁定态（新设备首次
 * 登录未解锁）下密文 base64 长串进索引会带来两个问题：
 *   1) 用户输英文/数字时 Fuse 模糊匹配（minMatchCharLength=1）假阳性命中一批本不该
 *      匹配的书签/组（base64 字母数字密集）；
 *   2) SearchSuggest / CommandPalette 建议项渲染密文 title/name 显示乱码。
 * 解锁后 store 被 decryptStoreItems 还原明文、_searchVersion 递增触发索引重建，搜索
 * 自动恢复。明文 / 普通三段文本（域名、版本号）不受影响（isThreePartCipher 已按
 * 段长 + base64 字形收紧判定）。
 */
function _plain(v: string): string {
  return isThreePartCipher(v) ? '' : v
}

type FuseInstance<T> = {
  search: (q: string, opts?: { limit?: number }) => Array<{ item: T; matches?: ReadonlyArray<{ key?: string; value?: string; indices: ReadonlyArray<readonly [number, number]> }> }>
}
type FuseCtor = new <T>(list: T[], opts: Record<string, unknown>) => FuseInstance<T>
type PinyinFn = (text: string, opts?: { toneType?: string; type?: string; pattern?: string; nonZh?: string }) => string[]
type MatchFn = (text: string, query: string, opts?: { continuous?: boolean; precision?: string }) => number[] | null

type FuseOptionKeyObject = { name: string; weight: number }
type IFuseOptions = {
  threshold?: number
  distance?: number
  includeScore?: boolean
  // D1-001：Fuse includeMatches 开启后才有 matches 供高亮
  includeMatches?: boolean
  minMatchCharLength?: number
  ignoreLocation?: boolean
  findAllMatches?: boolean
}
type FuseResult = {
  item: BookmarkSearchItem | GroupSearchItem
  refIndex?: number
  score?: number
  matches?: ReadonlyArray<{
    key?: string
    value?: string
    indices: ReadonlyArray<readonly [number, number]>
  }>
}

// ── 动态加载 fuse / pinyin ──
let FuseClass: FuseCtor | null = null
let _fuseLib: typeof FuseLib | null = null
let pinyinFn: PinyinFn | null = null
let matchFn: MatchFn | null = null
let _libsLoading: Promise<void> | null = null
/** 语义检索（含概念词表）同样按需加载；未就绪时不追加语义命中，与 Fuse 未就绪的降级口径一致 */
let _semanticFn: typeof SemanticFn | null = null
const ready = shallowRef(false)
const searchSemanticBookmarks: typeof SemanticFn = (...args) => {
  ensureSearchLibs()
  return _semanticFn?.(...args) ?? []
}

function ensureSearchLibs(): boolean {
  // 计算属性先展示字面匹配，首次慢加载就绪后自动重算，无需再输入一个字。
  if (ready.value) return true
  if (!_libsLoading) {
    _libsLoading = Promise.all([
      import('./searchFuse.js'),
      import('./pinyin.js'),
      // 语义检索加载失败不能连累主搜索
      import('./ai/semanticSearch.js').catch(() => null),
    ]).then(([fuseMod, pyMod, semMod]) => {
      _semanticFn = semMod?.searchSemanticBookmarks ?? null
      _fuseLib = fuseMod
      FuseClass = fuseMod.FuseClass as unknown as FuseCtor
      pinyinFn = pyMod.pinyin as PinyinFn
      matchFn = pyMod.match as MatchFn
      ready.value = true
    }).catch(e => {
      console.warn('[search] fuse/pinyin load failed:', e)
      _libsLoading = null
    })
  }
  return !!(FuseClass && pinyinFn)
}

/**
 * 拼音匹配（供卡片高亮复用同一份动态加载的 pinyin-pro，避免首屏静态引入 ~145KB gzip）。
 * 库未就绪时返回 null（调用方降级为不高亮），并顺带触发加载。
 * 搜索框聚焦时预拉，程序化查询也会触发加载。
 */
export function pinyinMatch(text: string, query: string): number[] | null {
  if (!text || !query) return null
  if (!matchFn) { ensureSearchLibs(); return null }
  const run = matchFn(text, query, { continuous: true })
  if (run?.length) return run
  // 分散命中只对汉字有意义；纯字母会把「Getting Started」里零散的 g、i、t 都标出来
  const loose = matchFn(text, query)
  return loose?.some(i => /[\u3400-\u9fff]/.test(text[i])) ? loose : null
}

/** 测试/预热：等待 fuse/pinyin 动态 import 完成 */
export async function preloadSearchLibs(): Promise<void> {
  ensureSearchLibs()
  if (_libsLoading) await _libsLoading
}

// ── 拼音缓存（避免同一条目重复计算）──
// L5 修复：旧实现 `_pyCache.size >= _PY_CACHE_MAX` 时执行 `_pyCache.clear()` 全量清空，
// 大数据集（数千条中文书签 title+notes 各算一次拼音逼近 10000）会反复触发全清，导致拼音
// 被重复同步计算（pinyin-pro 同步 CPU 密集），CRUD 重建时主线程被同步阻塞。Map 迭代顺序即
// 插入顺序，改为 LRU 淘汰最旧条目（删第一个 entry）而非全清。
/** starts：每个字的拼音在整串里的起点，用来判断命中是不是从某个字开头 */
interface PySyllables { py: string; starts: Set<number> }
const _pyCache = new Map<string, PySyllables>()
const _EMPTY_PY: PySyllables = { py: '', starts: new Set() }
const _pyInitialCache = new Map<string, string>()
const _PY_CACHE_MAX = 10000

function _syllables(text: string): PySyllables {
  if (!text) return _EMPTY_PY
  let cached = _pyCache.get(text)
  if (cached !== undefined) return cached
  if (!pinyinFn) { ensureSearchLibs(); return _EMPTY_PY }
  // LRU 淘汰：超限时删最早插入的条目（Map 第一个 entry），而非整表清空
  if (_pyCache.size >= _PY_CACHE_MAX) {
    const oldest = _pyCache.keys().next().value
    if (oldest !== undefined) _pyCache.delete(oldest)
  }
  const starts = new Set<number>()
  let py = ''
  for (const s of pinyinFn(text, { toneType: 'none', type: 'array' })) { starts.add(py.length); py += s }
  cached = { py, starts }
  _pyCache.set(text, cached)
  return cached
}

function _toPy(text: string): string {
  return _syllables(text).py
}

/**
 * 全拼命中必须从某个字的开头算起：整串拼音直接做子串匹配时，搜「AI」会命中「平台」（pingt·ai），
 * 结果里混进大半无关条目。原文 / 网址 / 首字母等字段有命中就照常保留；
 * 打错字的模糊命中没有完整子串，无从判断起点，也照常保留。
 */
export function _isPinyinAligned(hit: { item: unknown; matches?: ReadonlyArray<{ key?: string }> }, term: string): boolean {
  if (!hit.matches?.length) return true
  const q = term.toLowerCase()
  return hit.matches.some(m => {
    if (!m.key?.endsWith('Py')) return true
    const { py, starts } = _syllables((hit.item as Record<string, string>)[m.key.slice(0, -2)] || '')
    const text = py.toLowerCase()
    let pos = text.indexOf(q)
    if (pos < 0) return true
    for (; pos >= 0; pos = text.indexOf(q, pos + 1)) if (starts.has(pos)) return true
    return false
  })
}

function _toPyInitial(text: string): string {
  if (!text) return ''
  let cached = _pyInitialCache.get(text)
  if (cached !== undefined) return cached
  if (!pinyinFn) { ensureSearchLibs(); return '' }
  if (_pyInitialCache.size >= _PY_CACHE_MAX) {
    const oldest = _pyInitialCache.keys().next().value
    if (oldest !== undefined) _pyInitialCache.delete(oldest)
  }
  cached = pinyinFn(text, { pattern: 'first', toneType: 'none', type: 'array' }).join('').toLowerCase()
  _pyInitialCache.set(text, cached)
  return cached
}

// ── Fuse.js 配置 ──
const BOOKMARK_KEYS: FuseOptionKeyObject[] = [
  { name: 'title',          weight: 0.35 },
  { name: 'url',            weight: 0.25 },
  { name: 'notes',          weight: 0.15 },
  { name: 'username',       weight: 0.10 },
  { name: 'attrNames',      weight: 0.10 },
  { name: 'titlePy',        weight: 0.03 },
  { name: 'titlePyInitial', weight: 0.04 },
  { name: 'notesPy',        weight: 0.02 },
  { name: 'notesPyInitial', weight: 0.02 },
]

const GROUP_KEYS: FuseOptionKeyObject[] = [
  { name: 'name',               weight: 0.40 },
  { name: 'attrNames',          weight: 0.15 },
  { name: 'childTitle',         weight: 0.25 },
  { name: 'childUrl',           weight: 0.10 },
  { name: 'namePy',             weight: 0.05 },
  { name: 'namePyInitial',      weight: 0.05 },
  { name: 'childTitlePy',       weight: 0.05 },
  { name: 'childTitlePyInitial', weight: 0.05 },
]

const FUSE_OPTIONS: IFuseOptions = {
  threshold: 0.2,
  distance: 200,
  includeScore: true,
  // D1-001：无 includeMatches 时 Fuse 不返回 matches，搜索建议高亮永久为空
  includeMatches: true,
  minMatchCharLength: 1,
  ignoreLocation: true,
  findAllMatches: true,
}

// ── 搜索可序列化对象 ──
interface BookmarkSearchItem {
  id: string
  title: string
  url: string
  notes: string
  username: string
  attrNames: string
  titlePy: string
  titlePyInitial: string
  notesPy: string
  notesPyInitial: string
}

interface GroupSearchItem {
  id: string
  name: string
  attrNames: string
  childTitle: string
  childUrl: string
  namePy: string
  namePyInitial: string
  childTitlePy: string
  childTitlePyInitial: string
  // D2-2：把 bookmarkIds 折进索引项，searchWithHighlights 热路径不再每次 new Map 重建。
  // 仅供下游携带，不进 Fuse keys，不参与匹配；undefined 透传（见 _buildGroupSearchItems）。
  bookmarkIds: string[] | undefined
}

/** 属性 id → 显示名；搜索索引构建与降级路径共用 */
export function _buildAttrNameMap(customAttributes: CustomAttribute[]): Map<string, string> {
  return new Map(customAttributes.map(a => [a.id, a.name]))
}

/** 将勾选属性 id 映射为可搜的空格分隔名称串（名称密文过滤为空，防锁定态索引污染） */
export function _attrsToAttrNames(
  attributes: Record<string, boolean> | undefined,
  attrNameMap: Map<string, string>,
): string {
  if (!attributes) return ''
  return Object.keys(attributes)
    .filter(k => attributes[k])
    .map(k => _plain(attrNameMap.get(k) || ''))
    .filter(Boolean)
    .join(' ')
}

export function _buildBookmarkSearchItems(
  bookmarks: Bookmark[],
  customAttributes: CustomAttribute[],
): BookmarkSearchItem[] {
  const attrNameMap = _buildAttrNameMap(customAttributes)
  return bookmarks.map(b => {
    const title = _plain(b.title || '')
    const notes = _plain(b.notes || '')
    return {
      id: b.id,
      title,
      url: _plain(b.url || ''),
      notes,
      username: _plain(b.username || ''),
      attrNames: _attrsToAttrNames(b.attributes, attrNameMap),
      titlePy: _toPy(title),
      titlePyInitial: _toPyInitial(title),
      notesPy: _toPy(notes),
      notesPyInitial: _toPyInitial(notes),
    }
  })
}

export function _buildGroupSearchItems(
  groups: SiblingGroup[],
  bookmarkMap: Record<string, Bookmark>,
  customAttributes: CustomAttribute[],
): GroupSearchItem[] {
  const attrNameMap = _buildAttrNameMap(customAttributes)
  return groups.map(g => {
    const childTitles: string[] = []
    const childUrls: string[] = []
    for (const bid of g.bookmarkIds || []) {
      const b = bookmarkMap[bid]
      if (b && !b.deletedAt) { childTitles.push(_plain(b.title || '')); childUrls.push(_plain(b.url || '')) }
    }
    const ct = childTitles.join(' ')
    const name = _plain(g.name || '')
    return {
      id: g.id,
      name,
      attrNames: _attrsToAttrNames(g.attributes, attrNameMap),
      childTitle: ct,
      childUrl: childUrls.join(' '),
      namePy: _toPy(name),
      namePyInitial: _toPyInitial(name),
      childTitlePy: _toPy(ct),
      childTitlePyInitial: _toPyInitial(ct),
      // D2-2：透传原 bookmarkIds（g 无此字段时 undefined），供 searchWithHighlights O(1) 取用。
      bookmarkIds: g.bookmarkIds,
    }
  })
}

// ── 统一搜索缓存（供 searchBookmarkIds / searchWithHighlights 共享）──
// _bmBaseRef / _grpBaseRef 跟踪原始数组引用，
// 所有搜索函数共用同一份转换后的搜索项，避免双倍构建
// _bmVersion / _grpVersion 来自 dataStore._searchVersion，
// 仅在 CRUD 发生时重建 Fuse 索引，UI 筛选切换时不重建。
let _bmBaseRef: Bookmark[] | null = null
let _bmBaseItems: BookmarkSearchItem[] = []
let _bmBaseAttrs: CustomAttribute[] | null = null
let _bmFuse: FuseInstance<BookmarkSearchItem> | null = null
let _bmVersion = -1

let _grpBaseRef: SiblingGroup[] | null = null
let _grpBaseItems: GroupSearchItem[] = []
let _grpBaseAttrs: CustomAttribute[] | null = null
let _grpBaseMap: Record<string, Bookmark> | null = null
let _grpFuse: FuseInstance<GroupSearchItem> | null = null
let _grpVersion = -1
let _grpLiteral: ((term: string) => GroupSearchItem[]) | undefined

function _ensureBookmarkBase(bookmarks: Bookmark[], customAttributes: CustomAttribute[], version = -1, forceRebuild = false) {
  if (!ensureSearchLibs() || !FuseClass) {
    _bmFuse = null
    return false
  }
  // forceRebuild 为 true 时忽略版本检查，直接重建（用于搜索时触发）
  if (forceRebuild || bookmarks !== _bmBaseRef || customAttributes !== _bmBaseAttrs || version !== _bmVersion) {
    // 回收站里的条目不进索引：否则会先占满建议条数上限，再被调用方过滤掉，真正的结果反而出不来
    _bmBaseItems = _buildBookmarkSearchItems(bookmarks.filter(b => !b.deletedAt), customAttributes)
    _bmFuse = new FuseClass(_bmBaseItems, { ...FUSE_OPTIONS, keys: BOOKMARK_KEYS })
    _bmBaseRef = bookmarks
    _bmBaseAttrs = customAttributes
    _bmVersion = version
  }
  return true
}

function _ensureGroupBase(groups: SiblingGroup[], bookmarkMap: Record<string, Bookmark>, customAttributes: CustomAttribute[], version = -1, forceRebuild = false) {
  if (!ensureSearchLibs() || !FuseClass) {
    _grpFuse = null
    return false
  }
  if (forceRebuild || groups !== _grpBaseRef || bookmarkMap !== _grpBaseMap || customAttributes !== _grpBaseAttrs || version !== _grpVersion) {
    const live = groups.filter(g => !g.deletedAt)
    _grpBaseItems = _buildGroupSearchItems(live, bookmarkMap, customAttributes)
    // 笔记正文只做字面匹配，不进 Fuse：长文本做模糊匹配又慢又容易误中
    const inBody = _fuseLib!.noteBodyMatcher(live)
    const items = _grpBaseItems
    _grpLiteral = term => { const ids = inBody(term); return ids.size ? items.filter(g => ids.has(g.id)) : [] }
    _grpFuse = new FuseClass(_grpBaseItems, { ...FUSE_OPTIONS, keys: GROUP_KEYS })
    _grpBaseRef = groups
    _grpBaseMap = bookmarkMap
    _grpBaseAttrs = customAttributes
    _grpVersion = version
  }
  return true
}

/** 库未就绪时的 includes 降级（无拼音）
 *  L6 修复：旧实现仅匹配 title/url/notes/username 四字段，不含 attrNames（也缺拼音），
 *  与正常 Fuse 路径的 attrNames(权重 0.10) 范围不一致，降级时按自定义属性名搜不到对应书签。
 *  追加 attrNames 匹配，保持降级与正常路径覆盖范围一致（拼音是能力缺失，不再补）。 */
export function _fallbackBmIds(bookmarks: Bookmark[], query: string, customAttributes: CustomAttribute[] = []): Set<string> {
  const q = query.trim().toLowerCase()
  const attrNameMap = _buildAttrNameMap(customAttributes)
  return new Set(
    bookmarks
      .filter(b => {
        // 密文不进匹配：与 Fuse 索引路径口径一致（防锁定态密文 base64 假阳性）
        if (_plain(b.title || '').toLowerCase().includes(q)) return true
        if (_plain(b.url || '').toLowerCase().includes(q)) return true
        if (_plain(b.notes || '').toLowerCase().includes(q)) return true
        if (_plain(b.username || '').toLowerCase().includes(q)) return true
        // 属性名匹配：与 Fuse 路径的 attrNames 覆盖范围一致
        if (q && _attrsToAttrNames(b.attributes, attrNameMap).toLowerCase().includes(q)) return true
        return false
      })
      .map(b => b.id)
  )
}

export function _fallbackGrpIds(
  groups: SiblingGroup[],
  query: string,
  bookmarkMap: Record<string, Bookmark>,
  customAttributes: CustomAttribute[] = [],
): Set<string> {
  const q = query.trim().toLowerCase()
  const attrNameMap = _buildAttrNameMap(customAttributes)
  return new Set(
    groups
      .filter(g => {
        // 密文不进匹配：与 Fuse 索引路径口径一致
        if (_plain(g.name || '').toLowerCase().includes(q)) return true
        // 属性名匹配：与 Fuse 路径的 attrNames 覆盖范围一致
        if (q && _attrsToAttrNames(g.attributes, attrNameMap).toLowerCase().includes(q)) return true
        for (const bid of g.bookmarkIds || []) {
          const b = bookmarkMap[bid]
          if (b && !b.deletedAt && (_plain(b.title || '').toLowerCase().includes(q) || _plain(b.url || '').toLowerCase().includes(q))) return true
        }
        return false
      })
      .map(g => g.id)
  )
}

/**
 * 库未就绪 / 大规模模式首次查询（Worker 尚无任何结果可沿用）时的降级：按空白切词、各词 includes 取交集，
 * 与正式引擎的「多词 AND」口径一致，回包时结果不跳变（整串 includes 会把「docker 部署」当一个词）。
 */
function _andOfTerms(q: string, match: (term: string) => Set<string>): Set<string> {
  const terms = [...new Set(q.toLowerCase().split(/\s+/).filter(Boolean))]
  let acc: Set<string> | undefined
  for (const term of terms) {
    const ids = match(term)
    const prev: Set<string> | undefined = acc
    acc = prev ? new Set<string>([...prev].filter((id: string) => ids.has(id))) : ids
    if (!acc.size) break
  }
  return acc || new Set<string>()
}

/** bookmarkMap 条数（按引用缓存，Record 只在 CRUD 时换引用） */
const _mapSizeCache = new WeakMap<object, number>()
function _mapSize(map: Record<string, unknown>): number {
  let n = _mapSizeCache.get(map)
  if (n === undefined) { n = Object.keys(map).length; _mapSizeCache.set(map, n) }
  return n
}

/** 大规模引擎命中 → SearchResultItem（高亮区间转成与 Fuse 路径同构的段） */
function _hitToResultItem(h: SearchHit): SearchResultItem {
  const highlights: Record<string, HighlightSegment[]> = {}
  for (const [label, ranges] of Object.entries(h.highlights || {})) {
    const text = h.texts?.[label]
    if (text && ranges.length) highlights[label] = _buildHighlightSegments(text, ranges)
  }
  if (h.kind === 'grp') {
    return {
      id: h.id, name: h.title, _isGroup: true,
      _displayTitle: h.title || t('cards.unnamedGroup'),
      bookmarkIds: h.bookmarkIds,
      _highlights: highlights,
    }
  }
  return { id: h.id, title: h.title, url: h.url, _highlights: highlights }
}

// ── 公开 API ──

/**
 * 模糊搜索书签，返回匹配的 ID 集合。
 * query 为空时返回 null（表示无需过滤）。
 * 内部缓存 Fuse 实例，同一 bookmarks 数组引用不重复构建。
 * @param forceRebuild - true 时忽略版本检查强制重建（用于搜索时触发）
 */
export function searchBookmarkIds(
  bookmarks: Bookmark[],
  query: string,
  customAttributes: CustomAttribute[],
  version = -1,
  forceRebuild = false,
  enableSemantic = true,
): Set<string> | null {
  const q = query.trim()
  if (!q) return null
  // 显式 forceRebuild 或版本不匹配时重建
  const needsRebuild = forceRebuild || (!!_bmFuse && version !== _bmVersion)
  let matchedIds: Set<string>
  if (largeScaleSearch.shouldHandle(bookmarks.length)) {
    // 万级规模：增量倒排引擎（Worker 常驻）；结果未到时 includes 降级先顶上
    largeScaleSearch.sync({ bookmarks, customAttributes }, version)
    const res = largeScaleSearch.query(q, { kinds: 'bm' })
    matchedIds = res
      ? new Set(res.hits.map(h => h.id))
      : _andOfTerms(q, term => _fallbackBmIds(bookmarks, term, customAttributes))
  } else if (!_ensureBookmarkBase(bookmarks, customAttributes, version, needsRebuild) || !_bmFuse) {
    matchedIds = _andOfTerms(q, term => _fallbackBmIds(bookmarks, term, customAttributes))
  } else {
    const results = _fuseLib!.fuseSearch(_bmFuse, q, undefined, undefined, _isPinyinAligned)
    matchedIds = new Set(results.map(r => r.item.id))
  }

  // 融合自然语言语义意图搜索结果（如“找做流程图的”、“AI生图”等）
  if (enableSemantic && q.length >= 2) {
    const semanticMatches = searchSemanticBookmarks(q, bookmarks)
    for (const sm of semanticMatches) {
      if (!sm.isGroup && sm.score >= 40) {
        matchedIds.add(sm.id)
      }
    }
  }

  return matchedIds
}

/**
 * 模糊搜索组，返回匹配的 ID 集合。
 * 同时匹配组名、属性名、组内书签标题/URL。
 * query 为空时返回 null（表示无需过滤）。
 * 内部缓存 Fuse 实例，同一 groups 数组引用不重复构建。
 * @param version - dataStore._searchVersion，仅 CRUD 时递增，用于判断缓存是否有效
 * @param forceRebuild - true 时忽略版本检查强制重建（用于搜索时触发）
 */
export function searchGroupIds(
  groups: SiblingGroup[],
  query: string,
  bookmarkMap: Record<string, Bookmark>,
  customAttributes: CustomAttribute[],
  version = -1,
  forceRebuild = false,
  enableSemantic = true,
): Set<string> | null {
  const q = query.trim()
  if (!q) return null
  // 显式 forceRebuild 或版本不匹配时重建
  const needsRebuild = forceRebuild || (!!_grpFuse && version !== _grpVersion)
  let matchedIds: Set<string>
  if (largeScaleSearch.shouldHandle(_mapSize(bookmarkMap), groups.length)) {
    largeScaleSearch.sync({ groups, bookmarkMap, customAttributes }, version)
    const res = largeScaleSearch.query(q, { kinds: 'grp' })
    matchedIds = res
      ? new Set(res.hits.map(h => h.id))
      : _andOfTerms(q, term => _fallbackGrpIds(groups, term, bookmarkMap, customAttributes))
  } else if (!_ensureGroupBase(groups, bookmarkMap, customAttributes, version, needsRebuild) || !_grpFuse) {
    matchedIds = _andOfTerms(q, term => _fallbackGrpIds(groups, term, bookmarkMap, customAttributes))
  } else {
    const results = _fuseLib!.fuseSearch(_grpFuse, q, undefined, _grpLiteral, _isPinyinAligned)
    matchedIds = new Set(results.map(r => r.item.id))
  }

  // 融合自然语言语义意图搜索匹配的组
  if (enableSemantic && q.length >= 2) {
    const semanticMatches = searchSemanticBookmarks(q, [], groups)
    for (const sm of semanticMatches) {
      if (sm.isGroup && sm.score >= 40) {
        matchedIds.add(sm.id)
      }
    }
  }

  return matchedIds
}

// ── 带高亮信息的搜索（供 SearchSuggest 使用）──
export interface HighlightSegment { text: string; highlight: boolean }
export interface SearchResultItem {
  id: string
  title?: string
  name?: string
  url?: string
  bookmarkIds?: string[]
  _isGroup?: boolean
  _displayTitle?: string
  _highlights: Record<string, HighlightSegment[]>
  _divider?: string
  _semanticReason?: string
  _isAiAction?: boolean
}

export function _buildHighlightSegments(text: string, indices: ReadonlyArray<readonly [number, number]>): HighlightSegment[] {
  const segments: HighlightSegment[] = []
  let cursor = 0
  for (const [start, end] of indices) {
    if (start > cursor) segments.push({ text: text.slice(cursor, start), highlight: false })
    segments.push({ text: text.slice(start, end + 1), highlight: true })
    cursor = Math.max(cursor, end + 1)
  }
  if (cursor < text.length) segments.push({ text: text.slice(cursor), highlight: false })
  return segments.length ? segments : [{ text, highlight: false }]
}

export function _extractHighlights(fuseResult: FuseResult, keyMap: Record<string, string>): Record<string, HighlightSegment[]> {
  const out: Record<string, HighlightSegment[]> = {}
  const ranges: Record<string, ReadonlyArray<readonly [number, number]>> = {}
  for (const match of fuseResult.matches || []) {
    if (!match.key || !match.indices?.length) continue
    // M8 修复：拼音 key（titlePy/notesPy/namePy/childTitlePy 等）命中时，Fuse 的 match.value 是
    // 拼音串（如 'kaiFaGongJu' 或 'kfgj'）、indices 指向拼音串的字符位置。若把拼音串作 text 生成高亮段，
    // SearchSuggest/CommandPalette 的建议项名称位置会渲染出拼音字符而非中文原文（如 'kaiFaGongJu'
    // 而非'开发工具'）。拼音 key 命中时跳过段生成，仅让该字段其他原文 key 命中（若有）正常高亮，
    // 渲染层对无原文字段段时用 fallback 原文显示（SearchSuggest 已用 item.title/name 显示主标题）。
    if (match.key.endsWith('Py') || match.key.endsWith('PyInitial')) continue
    const label = keyMap[match.key] || match.key
    // 多词检索时同一字段会有多条命中，合并后再切段，否则只剩最后一个词高亮
    ranges[label] = ranges[label] && _fuseLib ? _fuseLib.mergeMatchRanges([...ranges[label], ...match.indices]) : match.indices
    out[label] = _buildHighlightSegments(match.value || '', ranges[label])
  }
  return out
}

/** 将字符下标合并为不重叠且按顺序递增的闭区间 [start, end] */
export function _indicesToRanges(indices: number[]): [number, number][] {
  if (!indices || !indices.length) return []
  const sorted = Array.from(new Set(indices)).sort((a, b) => a - b)
  const ranges: [number, number][] = []
  let rangeStart = sorted[0]
  let prev = sorted[0]
  for (let i = 1; i < sorted.length; i++) {
    const curr = sorted[i]
    if (curr === prev + 1) {
      prev = curr
    } else {
      ranges.push([rangeStart, prev])
      rangeStart = curr
      prev = curr
    }
  }
  ranges.push([rangeStart, prev])
  return ranges
}

// 组结果预算：混合搜索中组预分组数上限（Fuse limit / slice / 最终拼接上限 maxResults + 该值）。
// 与书签 maxResults 默认 8 区分；调整组建议条数只改此一处。
const GROUP_SUGGEST_LIMIT = 4

// ── searchWithHighlights 需要的 key 映射 ──
const BM_KEY_MAP = {
  title: 'title',
  url: 'url',
  notes: 'notes',
  username: 'username',
  attrNames: 'attrNames',
  titlePy: 'title',
  titlePyInitial: 'title',
  notesPy: 'notes',
  notesPyInitial: 'notes',
}
const GRP_KEY_MAP = {
  name: 'name',
  attrNames: 'attrNames',
  childTitle: 'childTitle',
  childUrl: 'childUrl',
  namePy: 'name',
  namePyInitial: 'name',
  childTitlePy: 'childTitle',
  childTitlePyInitial: 'childTitle',
}

/**
 * 带高亮信息的混合搜索（书签 + 组），供 SearchSuggest 使用。
 * 复用统一搜索引擎缓存，避免双倍构建 Fuse 索引。
 */
export function searchWithHighlights(
  bookmarks: Bookmark[],
  groups: SiblingGroup[],
  query: string,
  bookmarkMap: Record<string, Bookmark>,
  customAttributes: CustomAttribute[],
  maxResults: number = 8,
  version = -1,
  forceRebuild = false,
  enableSemantic = true,
): SearchResultItem[] {
  if (!query.trim()) return []
  const q = query.trim()

  let bookmarkResults: SearchResultItem[] = []
  let groupResults: SearchResultItem[] = []

  // 版本匹配则直接搜索；版本不匹配（CRUD 后）强制重建
  const needsRebuildBm = forceRebuild || (!!_bmFuse && version !== _bmVersion)
  const largeRes = largeScaleSearch.shouldHandle(bookmarks.length, groups.length)
    ? (largeScaleSearch.sync({ bookmarks, groups, customAttributes }, version),
      largeScaleSearch.query(q, { kinds: 'both', limit: maxResults, groupLimit: GROUP_SUGGEST_LIMIT, highlights: true }))
    : undefined
  if (largeRes) {
    // 万级规模：引擎已按混合分排序并带回原文高亮区间（拼音命中已回映射到汉字）
    for (const h of largeRes.hits) {
      if (h.kind === 'grp') groupResults.push(_hitToResultItem(h))
      else bookmarkResults.push(_hitToResultItem(h))
    }
  } else if (largeRes === null || !_ensureBookmarkBase(bookmarks, customAttributes, version, needsRebuildBm) || !_bmFuse) {
    // largeRes === null：大规模模式下 Worker 结果未到，直接 includes 降级（绝不在主线程建 Fuse）
    // 降级：无高亮
    const bmIds = _andOfTerms(q, term => _fallbackBmIds(bookmarks, term, customAttributes))
    bookmarkResults = bookmarks.filter(b => !b.deletedAt && bmIds.has(b.id)).slice(0, maxResults).map(b => ({
      id: b.id, title: _plain(b.title || ''), url: _plain(b.url || ''), _highlights: {},
    }))
    const grpIds = _andOfTerms(q, term => _fallbackGrpIds(groups, term, bookmarkMap, customAttributes))
    groupResults = groups.filter(g => !g.deletedAt && grpIds.has(g.id)).slice(0, GROUP_SUGGEST_LIMIT).map(g => ({
      id: g.id, name: _plain(g.name || ''), _isGroup: true,
      _displayTitle: _plain(g.name || '') || t('cards.unnamedGroup'),
      bookmarkIds: g.bookmarkIds,
      _highlights: {},
    }))
  } else {
    const bmResults = _fuseLib!.fuseSearch(_bmFuse, q, maxResults, undefined, _isPinyinAligned)
    bookmarkResults = bmResults.map(r => {
      const highlights = _extractHighlights(r as unknown as FuseResult, BM_KEY_MAP)
      const bmItem = r.item as BookmarkSearchItem
      // 拼音/首字母命中时，若中文标题未被精确命中高亮，用 matchFn 补齐中文高亮段
      if (!highlights.title && matchFn && bmItem.title) {
        try {
          const matchedIndices = pinyinMatch(bmItem.title, q)
          if (matchedIndices && matchedIndices.length) {
            highlights.title = _buildHighlightSegments(bmItem.title, _indicesToRanges(matchedIndices))
          }
        } catch { /* 忽略 */ }
      }
      return {
        id: r.item.id,
        title: bmItem.title,
        url: bmItem.url,
        _highlights: highlights,
      }
    })

    const needsRebuildGrp = forceRebuild || (!!_grpFuse && version !== _grpVersion)
    if (_ensureGroupBase(groups, bookmarkMap, customAttributes, version, needsRebuildGrp) && _grpFuse) {
      const grpResults = _fuseLib!.fuseSearch(_grpFuse, q, GROUP_SUGGEST_LIMIT, _grpLiteral, _isPinyinAligned)
      groupResults = grpResults.map(r => {
        const highlights = _extractHighlights(r as unknown as FuseResult, GRP_KEY_MAP)
        const grpItem = r.item as GroupSearchItem
        if (!highlights.name && matchFn && grpItem.name) {
          try {
            const matchedIndices = pinyinMatch(grpItem.name, q)
            if (matchedIndices && matchedIndices.length) {
              highlights.name = _buildHighlightSegments(grpItem.name, _indicesToRanges(matchedIndices))
            }
          } catch { /* 忽略 */ }
        }
        return {
          id: r.item.id,
          name: grpItem.name,
          _isGroup: true,
          _displayTitle: grpItem.name || t('cards.unnamedGroup'),
          bookmarkIds: grpItem.bookmarkIds,
          _highlights: highlights,
        }
      })
    }
  }

  // 融合自然语言语义意图搜索结果（当字数 >= 2 时）
  if (enableSemantic && q.length >= 2) {
    const semanticMatches = searchSemanticBookmarks(q, bookmarks, groups)
    const existingBmIds = new Set(bookmarkResults.map(r => r.id))
    const existingGrpIds = new Set(groupResults.map(r => r.id))

    for (const sm of semanticMatches) {
      if (sm.score < 40) continue
      if (sm.isGroup) {
        if (!existingGrpIds.has(sm.id) && groupResults.length < GROUP_SUGGEST_LIMIT + 2) {
          const g = groups.find(item => item.id === sm.id)
          groupResults.push({
            id: sm.id,
            name: _plain(sm.title),
            _isGroup: true,
            _displayTitle: _plain(sm.title) || t('cards.unnamedGroup'),
            bookmarkIds: g?.bookmarkIds,
            _highlights: {},
            _semanticReason: sm.reason,
          })
          existingGrpIds.add(sm.id)
        }
      } else {
        if (!existingBmIds.has(sm.id) && bookmarkResults.length < maxResults + 4) {
          bookmarkResults.push({
            id: sm.id,
            title: _plain(sm.title),
            url: _plain(sm.url),
            _highlights: {},
            _semanticReason: sm.reason,
          })
          existingBmIds.add(sm.id)
        }
      }
    }
  }

  if (!groupResults.length) return bookmarkResults.slice(0, maxResults)
  if (!bookmarkResults.length) return groupResults.slice(0, maxResults)
  return [...groupResults, ...bookmarkResults].slice(0, maxResults + GROUP_SUGGEST_LIMIT)
}

/**
 * 清空所有搜索缓存（拼音缓存 + Fuse 实例缓存）
 * 数据大量变更时调用
 */
export function clearSearchCache(): void {
  largeScaleSearch.reset()
  _fuseLib?.clearNoteTextCache()
  _pyCache.clear()
  _pyInitialCache.clear()
  _bmBaseRef = null; _bmBaseItems = []; _bmBaseAttrs = null; _bmFuse = null; _bmVersion = -1
  _grpBaseRef = null; _grpBaseItems = []; _grpBaseMap = null; _grpBaseAttrs = null; _grpFuse = null; _grpVersion = -1; _grpLiteral = undefined
}

/** 大库在后台线程检索：该词的结果没回来前，建议列表里还是上一个词的 */
export const isSearchPending = (q: string): boolean => largeScaleSearch.isPending(q.trim())
