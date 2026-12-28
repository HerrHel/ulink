/**
 * searchCore/types.ts — 检索核心的数据契约（主线程 ↔ Worker 结构化克隆传输）
 *
 * Slim 文档是主线程把 Bookmark / SiblingGroup「脱水」后的最小可检索形态：
 * - 已过滤 E2E 锁定态密文（主线程做，Worker 不引 crypto.ts）；
 * - 属性 id 已解析为显示名；笔记保持原始（可能是 HTML），由 RagCore 转纯文本；
 * - 软删除不发送（删除即 remove），与 Fuse 路径「软删在结果层过滤」最终结果一致。
 */

export interface SlimBookmark {
  id: string
  title: string
  url: string
  notes: string
  username: string
  attrNames: string[]
  categoryId: string
  categoryName: string
  parentId: string
  useCount: number
}

export interface SlimGroup {
  id: string
  name: string
  /** 组笔记原文（TipTap HTML，仅 RAG 使用，不进关键词检索——与原 Fuse GROUP_KEYS 口径一致） */
  notes: string
  attrNames: string[]
  categoryId: string
  categoryName: string
  bookmarkIds: string[]
  useCount: number
}

/** 增量补丁：upsert 覆盖同 id，remove 按 id 删除；reset=true 先清空再应用 */
export interface DataPatch {
  reset?: boolean
  bookmarks?: SlimBookmark[]
  groups?: SlimGroup[]
  removedBookmarks?: string[]
  removedGroups?: string[]
}

export type HitKind = 'bm' | 'grp'

export interface SearchOptions {
  kinds: 'bm' | 'grp' | 'both'
  /** 每类返回上限；省略 = 不限（过滤路径） */
  limit?: number
  /** 组结果上限（kinds='both' 时生效，默认同 limit） */
  groupLimit?: number
  /** 是否计算高亮区间（建议列表需要，过滤路径不需要） */
  highlights?: boolean
  /** 是否让标签图谱「召回」无关键词命中的文档（RAG/探索用；过滤路径必须 false） */
  expandGraph?: boolean
}

export interface SearchHit {
  id: string
  kind: HitKind
  score: number
  /** 关键词 / 拼音得分 */
  kw: number
  /** 标签图谱共现得分 */
  graph: number
  /** 展示用原文 */
  title: string
  url?: string
  bookmarkIds?: string[]
  /** 高亮：展示字段名 → 原文闭区间列表（拼音命中已回映射到原文汉字） */
  highlights?: Record<string, Array<[number, number]>>
  /** 原文（高亮字段对应的展示文本） */
  texts?: Record<string, string>
}

export interface RagNeighbor { name: string; weight: number }

export interface RagChunk {
  id: string
  sourceType: 'bookmark' | 'group_note' | 'group_item'
  sourceId: string
  title: string
  url?: string
  content: string
  tags: string[]
  category: string
  score?: number
  matchedReason?: string
}

// ── Worker 消息协议 ──
export type WorkerRequest =
  | { type: 'patch'; epoch: number; patch: DataPatch; cacheOwner?: string }
  | { type: 'search'; reqId: number; epoch: number; query: string; opts: SearchOptions }
  | { type: 'rag'; reqId: number; epoch: number; query: string; maxChunks: number; neighbors: RagNeighbor[] }
  | { type: 'stats'; reqId: number }

export type WorkerResponse =
  | { type: 'ready' }
  | { type: 'patched'; epoch: number; ms: number; docs: number; restored?: boolean }
  | { type: 'search'; reqId: number; epoch: number; hits: SearchHit[]; ms: number }
  | { type: 'rag'; reqId: number; epoch: number; chunks: RagChunk[]; ms: number }
  | { type: 'stats'; reqId: number; stats: Record<string, number> }
  | { type: 'error'; reqId?: number; message: string }
