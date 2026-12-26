/**
 * chatSessions.ts — AI 侧边栏历史会话管理与本地持久化
 * 职责：
 * 1. 负责多会话 (Sessions) 的创建、切换、更新与清理；
 * 2. 自动由首句输入提炼会话标题；
 * 3. 严格限制会话数 (20) 与单会话消息数 (30)，防 localStorage 溢出；
 * 4. 纯净函数 + storageSafe 兜底，与测试环境无缝兼容。
 */

import { safeGetItem, safeSetItem, safeJsonParse } from '../storageSafe.js'
import type { AiCandidateBookmark } from '../../types/ai.js'
import type { AiSendSummary } from './sendSummary.js'
import type { AttachedMediaFile } from './attachmentHelper.js'
import type { ToolExecStatus } from './toolResult.js'
import { redactSensitivePatterns } from './secretFilter.js'
import { isThreePartCipher } from '../../crypto.js'
import { getVaultKeyForPersist } from '../vaultKeyRing.js'
import { decryptSnapshot, encryptSnapshot, isVaultEnvelope } from '../vaultCrypto.js'
import { onLeavePrivateSpace } from '../privateSpace.js'
import {
  markSessionDirty,
  markSessionsDeleted,
  resetAiSyncState,
  scheduleAiSync,
} from './aiSyncBus.js'

export type { AttachedMediaFile }

export const K_AI_SESSIONS = 'lv_ai_sessions_v1'
export const K_AI_CUR_SESSION = 'lv_ai_cur_session_v1'
const MAX_SESSIONS = 50
const MAX_TURNS_PER_SESSION = 30
const CLOUD_MAX_TURNS_BYTES = 240_000

export interface ChatTurnStep {
  text: string
  done?: boolean
}

export interface ChatActionCard {
  type: 'dedup' | 'trash' | 'move' | 'clean' | 'custom' | 'draft_diff' | 'dag_plan'
  title: string
  desc?: string
  buttonText: string
  actionName: string
  executing?: boolean
  completed?: boolean
  resultGid?: string
  resultCatId?: string
  selectedCandidateUrls?: string[]
  payload?: Record<string, unknown>
}

/** 模型发起的工具调用（随 assistant 轮持久化，供多轮历史回传） */
export interface ChatToolCall {
  id: string
  name: string
  arguments?: Record<string, unknown>
}

/** 工具真实执行结果（随 assistant 轮持久化，多轮对话不再失忆） */
export interface ChatToolResult {
  toolCallId: string
  name: string
  resultText: string
  /** 语义状态：只有 executed 代表操作真的落地；proposed 只生成了待确认卡片 */
  status?: ToolExecStatus
}

export interface AttachedCardMeta {
  type: 'bm' | 'group' | 'cat'
  id: string
  title: string
  url?: string
}

export interface ChatTurn {
  id: string
  role: 'user' | 'assistant'
  content: string
  /** 拖拽关联的卡片/笔记附件元数据（持久化于历史会话） */
  attachedCards?: AttachedCardMeta[]
  /** 附加的文件/图片/视频列表 */
  attachedFiles?: AttachedMediaFile[]
  /** 包含完整注入附件数据的后台提示词（供多轮对话历史精准回溯） */
  promptContent?: string
  /** 发送前透明摘要：本次实际发给 AI 的数据构成（可展开查看，隐私透明） */
  sendSummary?: AiSendSummary
  candidates?: AiCandidateBookmark[]
  loading?: boolean
  timestamp: number
  steps?: ChatTurnStep[]
  actionCard?: ChatActionCard
  _traceOpen?: boolean
  /** 长任务进行中的进度文案，结束即清 */
  _progressText?: string
  reasoning?: string
  reasoningTimeMs?: number
  isThinking?: boolean
  _thinkingOpen?: boolean
  /** 本轮模型自主发起的工具调用 */
  toolCalls?: ChatToolCall[]
  /** 工具执行的真实结果（含展示用 resultText 与回传用 toolResultText） */
  toolResults?: ChatToolResult[]
  /** 工具调用前模型的首轮文本（多轮回传时还原 assistant→tool→assistant 协议链用） */
  preToolContent?: string
  /** 预判用户下一步最可能说的快捷小按钮 (Smart Quick-Action / Follow-up Pills) */
  suggestedReplies?: string[]
}

export interface AiChatSession {
  id: string
  title: string
  /** 手动重命名时间戳：跨端同步标题更新但不改 updatedAt（避免重排历史列表） */
  titleUpdatedAt?: number
  turns: ChatTurn[]
  createdAt: number
  updatedAt: number
  /** 'vault' 表示会话在私密空间产生，严禁同步到云端明文会话表 */
  space?: 'main' | 'vault'
}

export interface CloudAiSessionPayload {
  id: string
  title: string
  titleUpdatedAt?: number
  turns: ChatTurn[]
  createdAt: number
  updatedAt: number
  deletedAt: number | null
}

/**
 * 会话是否仍为「未命名」空标题：空串为当前语义（标题文案由展示侧走 i18n），
 * '新会话' 为存量数据中的旧默认标题，仅作兼容识别，不作为新标题写入。
 */
export function isDefaultSessionTitle(title: string | undefined | null): boolean {
  return !title || title === '新会话'
}

/** 按 Unicode 码点截断：String.slice 会按 UTF-16 码元切，emoji 会被切成半个代理对 */
export function truncateCodePoints(text: string, max: number): string {
  const chars = Array.from(text)
  return chars.length > max ? chars.slice(0, max).join('') : text
}

/** 提取前 16 个字符作为会话标题（无可用文本时留空，展示侧回退到 i18n 默认标题） */
export function extractSessionTitle(query: string): string {
  const clean = query.trim().replace(/^[\/\s]+/, '')
  if (!clean || isThreePartCipher(clean)) return ''
  return Array.from(clean).length > 16 ? truncateCodePoints(clean, 16) + '…' : clean
}

// ── 私密空间的会话 ──
// 只在内存里是明文，落盘是数据密钥加密的信封；会话 id 带前缀，归属不看「此刻在哪个空间」，
// 所以在途回答跨空间写回也不会串。

export const K_AI_VAULT_SESSIONS = 'lv_ai_vault_sessions_v1'
const K_UNREADABLE = K_AI_VAULT_SESSIONS + '.unreadable'
const VAULT_ID = 'vault-'
type Scope = 'main' | 'vault'
/** 非 null = 正在私密空间 */
let _vault: AiChatSession[] | null = null
let _vaultCur = ''
let _opening: Promise<void> | null = null
/** 旧会话还没解出来：此时写盘会把它们盖掉，先攒着 */
let _loading = false
let _writeSeq = 0
let _gen = 0
let _writing: Promise<unknown> = Promise.resolve()

const byUpdated = (list: AiChatSession[]) => list.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
const scopeNow = (): Scope => (_vault ? 'vault' : 'main')
const scopeOf = (id: string): Scope => (id.startsWith(VAULT_ID) ? 'vault' : 'main')

function _writeVault(): void {
  const dk = getVaultKeyForPersist()
  if (!dk || !_vault || _loading) return
  const list = _vault
  const seq = ++_writeSeq
  _writing = _writing.then(async () => {
    if (seq !== _writeSeq) return
    const env = JSON.stringify(await encryptSnapshot(dk, list))
    if (!safeSetItem(K_AI_VAULT_SESSIONS, env)) storageErrorHandler?.()
  }).catch(() => { console.warn('[vault] AI 会话保存失败') })
}

/** 进入私密空间：解出私密会话，并把旧版本明文留下的私密会话搬进密文 */
export function openVaultSessions(): Promise<void> {
  if (_opening) return _opening
  const dk = getVaultKeyForPersist()
  if (!dk) return Promise.resolve()
  const gen = ++_gen
  _vault = []
  _loading = true
  _opening = (async () => {
    const before = safeGetItem(K_AI_VAULT_SESSIONS)
    const raw = safeJsonParse<unknown>(before, null)
    const saved = isVaultEnvelope(raw) ? await decryptSnapshot(dk, raw).catch(() => null) : []
    // 解不开不等于没有：原样另存，不让后面的保存盖掉
    if (saved === null && before && !safeGetItem(K_UNREADABLE)) safeSetItem(K_UNREADABLE, before)
    if (gen !== _gen || !_vault) return
    _loading = false
    const typed = _vault.some((s) => s.turns.length > 0)
    const legacy = readDisk().filter((s) => s.space === 'vault').map((s) => ({ ...s, id: VAULT_ID + s.id }))
    const have = new Set(_vault.map((s) => s.id))
    _vault = byUpdated([..._vault, ...[...validSessions(saved), ...legacy].filter((s) => !have.has(s.id))])
    if (!legacy.length && !typed) return
    _writeVault()
    await _writing
    // 密文确实写进去了才删明文
    if (safeGetItem(K_AI_VAULT_SESSIONS) !== before) {
      safeSetItem(K_AI_SESSIONS, JSON.stringify(readDisk().filter((s) => s.space !== 'vault')))
    }
  })()
  return _opening
}

/** 离开私密空间：清掉内存里的明文 */
export function closeVaultSessions(): void {
  _gen++
  _loading = false
  _vault = null
  _vaultCur = ''
  _opening = null
}
onLeavePrivateSpace(closeVaultSessions)

function validSessions(list: unknown): AiChatSession[] {
  if (!Array.isArray(list)) return []
  return list.filter(
    (s): s is AiChatSession =>
      !!s && typeof s === 'object' && typeof s.id === 'string' && Array.isArray(s.turns),
  )
}

/** 主页会话的落盘内容，含旧版本留下、还没搬走的私密会话 */
function readDisk(): AiChatSession[] {
  return validSessions(safeJsonParse<unknown>(safeGetItem(K_AI_SESSIONS), null))
}

/** 加载当前空间的会话（元素级校验：坏数据/半截 JSON 不进会话列表）。云同步必须传 'main' */
export function loadSessions(scope: Scope = scopeNow()): AiChatSession[] {
  if (scope === 'vault') return _vault ? [..._vault] : []
  return byUpdated(readDisk().filter((s) => s.space !== 'vault'))
}

/** localStorage 写失败时由 UI 层注册的通知钩子（纯数据层不直接依赖 toast） */
let storageErrorHandler: (() => void) | null = null
export function setSessionStorageErrorHandler(fn: (() => void) | null): void {
  storageErrorHandler = fn
}

/** 保存会话列表：主页写 localStorage，私密空间写密文 */
export function saveSessions(sessions: AiChatSession[], scope: Scope = scopeNow()): void {
  try {
    // #34 落盘脱敏如实清单（注释与实际处理一一对应，不再宣称「全部文本字段」却漏字段）：
    //  - 会话级：title 脱敏；
    //  - turn 文本：content / reasoning / preToolContent / steps[].text /
    //    toolCalls[].arguments 字符串值 / suggestedReplies / promptContent /
    //    toolResults[].resultText 脱敏；
    //  - 结构化对象：sendSummary / candidates / attachedCards / actionCard（含 payload、
    //    title、buttonText、desc、selectedCandidateUrls 等全部字符串）统一递归脱敏；
    //  - 媒体：attachedFiles[].dataUrl 一律不落盘——明文 base64 常含证件/隐私图像，
    //    旧实现仅对 >32768 字符裁剪，≤32768 的小图仍明文持久化，属漏脱敏；
    //    textContent 脱敏 + 4000 字截断。
    //  - loadSessions 读取兼容：脱敏只替换字符串值、保留对象结构与字段名，缺字段时
    //    展示侧按无预览/无值降级（AttachedMediaFile.dataUrl 本就可选）。
    const redactText = (v: string | undefined): string | undefined =>
      v === undefined ? undefined : redactSensitivePatterns(v)
    /** 递归脱敏任意嵌套结构里的字符串值；数组/对象保结构，数字/布尔/空值原样，避免破坏读取兼容 */
    function redactDeep<T>(value: T): T {
      if (typeof value === 'string') return redactSensitivePatterns(value) as unknown as T
      if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as unknown as T
      if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {}
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v)
        return out as unknown as T
      }
      return value
    }
    // toolCalls.arguments 是对象：仅对其中字符串值脱敏，其余类型原样保留
    const redactArgs = (args: Record<string, unknown> | undefined): Record<string, unknown> | undefined => {
      if (!args) return args
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(args)) out[k] = typeof v === 'string' ? redactSensitivePatterns(v) : v
      return out
    }
    const trimmed = sessions.slice(0, MAX_SESSIONS).map((s) => ({
      ...s,
      title: redactSensitivePatterns(s.title),
      turns: (s.turns || []).slice(-MAX_TURNS_PER_SESSION).map((t) => ({
        ...t,
        loading: false, // 存盘时 loading 必须置 false
        isThinking: false, // 存盘时 isThinking 置 false
        content: redactSensitivePatterns(t.content).slice(0, 20000),
        reasoning: redactText(t.reasoning)?.slice(0, 8000),
        preToolContent: redactText(t.preToolContent)?.slice(0, 8000),
        steps: t.steps?.map((step) => ({ ...step, text: redactSensitivePatterns(step.text).slice(0, 2000) })),
        toolCalls: t.toolCalls?.map((c) => ({ ...c, arguments: redactArgs(c.arguments) })),
        suggestedReplies: t.suggestedReplies?.map((r) => redactSensitivePatterns(r)),
        // #34：actionCard 整体递归脱敏（payload/title/buttonText/desc/selectedCandidateUrls）
        actionCard: t.actionCard ? redactDeep(t.actionCard) : t.actionCard,
        // #34：sendSummary / candidates / attachedCards 纳入脱敏
        sendSummary: t.sendSummary ? redactDeep(t.sendSummary) : t.sendSummary,
        candidates: t.candidates ? redactDeep(t.candidates) : t.candidates,
        attachedCards: t.attachedCards ? redactDeep(t.attachedCards) : t.attachedCards,
        // #34：媒体 dataUrl 一律不落盘，textContent 脱敏 + 截断
        attachedFiles: t.attachedFiles?.map((f) => ({
          ...f,
          dataUrl: undefined,
          textContent: f.textContent ? redactSensitivePatterns(f.textContent.slice(0, 4000)).slice(0, 4000) : undefined,
        })),
        promptContent: t.promptContent
          ? redactSensitivePatterns(t.promptContent.slice(0, 8000))
          : t.promptContent,
        toolResults: t.toolResults?.map((r) => ({
          ...r,
          resultText: redactSensitivePatterns(r.resultText).slice(0, 8000),
        })),
      })),
    }))
    if (scope === 'vault') {
      if (!_vault) return
      _vault = trimmed
      _writeVault()
      return
    }
    const legacy = readDisk().filter((s) => s.space === 'vault')
    // 配额护栏：localStorage 约 5MB（UTF-16 字符数口径）。单轮 reasoning/工具结果无上限时，
    // 长对话 + 多会话会直接超限；旧实现忽略 safeSetItem 返回值，内存里正常、刷新后整段丢失。
    const MAX_JSON_CHARS = 4_500_000
    let payload = trimmed
    let json = JSON.stringify(payload)
    while (json.length > MAX_JSON_CHARS && payload.length > 1) {
      payload = payload.slice(0, -1) // 丢最旧会话
      json = JSON.stringify(payload)
    }
    if (json.length > MAX_JSON_CHARS) {
      // 单个会话仍超限：只保留最近 5 轮并去掉可重建/大体积字段
      payload = payload.map((s) => ({
        ...s,
        turns: (s.turns || []).slice(-5).map((t) => ({
          ...t,
          reasoning: t.reasoning?.slice(0, 2000),
          content: t.content?.slice(0, 8000),
          promptContent: undefined,
          attachedFiles: undefined,
          toolResults: undefined,
        })),
      }))
      json = JSON.stringify(payload)
    }
    if (legacy.length) json = JSON.stringify([...payload, ...legacy])
    if (!safeSetItem(K_AI_SESSIONS, json)) {
      console.error('[ulink] saveSessions: localStorage 写入失败（配额满），本次会话未持久化')
      storageErrorHandler?.()
    }
  } catch (e) {
    console.warn('[ulink] saveSessions failed:', e)
  }
}

/** 获取当前激活的会话 ID */
export function getCurrentSessionId(scope: Scope = scopeNow()): string | null {
  if (scope === 'vault') return _vaultCur || null
  return safeGetItem(K_AI_CUR_SESSION) || null
}

/** 设置当前激活的会话 ID */
export function setCurrentSessionId(id: string): void {
  if (scopeOf(id) === 'vault') { _vaultCur = id; return }
  if (!safeSetItem(K_AI_CUR_SESSION, id)) {
    console.error('[ulink] setCurrentSessionId: localStorage 写入失败')
    storageErrorHandler?.()
  }
}

/** 创建新会话 */
export function createNewSession(initialTitle?: string): AiChatSession {
  const now = Date.now()
  const session: AiChatSession = {
    id: (_vault ? VAULT_ID : '') + 'session-' + now + '-' + Math.random().toString(36).slice(2, 6),
    title: initialTitle || '',
    turns: [],
    createdAt: now,
    updatedAt: now,
    ...(_vault ? { space: 'vault' as const } : {}),
  }
  const all = loadSessions()
  all.unshift(session)
  saveSessions(all)
  setCurrentSessionId(session.id)
  return session
}

/** 将单条会话裁剪并脱敏为适合云端存储的轻量主干结构（私密空间与空草稿返回 null） */
export function pruneSessionForCloud(session: AiChatSession): CloudAiSessionPayload | null {
  if (!session || session.space === 'vault') return null
  if (!Array.isArray(session.turns) || session.turns.length === 0) return null

  function redactDeep<T>(value: T): T {
    if (typeof value === 'string') return redactSensitivePatterns(value) as unknown as T
    if (Array.isArray(value)) return value.map((v) => redactDeep(v)) as unknown as T
    if (value && typeof value === 'object') {
      const out: Record<string, unknown> = {}
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) out[k] = redactDeep(v)
      return out as unknown as T
    }
    return value
  }

  const pruneTurn = (t: ChatTurn): ChatTurn => {
    const out: ChatTurn = {
      id: t.id,
      role: t.role,
      content: redactSensitivePatterns(t.content || '').slice(0, 16000),
      timestamp: typeof t.timestamp === 'number' ? t.timestamp : Date.now(),
    }
    if (t.attachedCards?.length) out.attachedCards = redactDeep(t.attachedCards.slice(0, 12))
    if (t.attachedFiles?.length) {
      out.attachedFiles = t.attachedFiles.slice(0, 10).map((f) => ({
        id: f.id,
        name: redactSensitivePatterns(f.name || ''),
        type: f.type,
        mimeType: f.mimeType,
        size: f.size,
        sizeFormatted: f.sizeFormatted,
        ...(typeof f.durationSec === 'number' ? { durationSec: f.durationSec } : {}),
      }))
    }
    if (t.candidates?.length) out.candidates = redactDeep(t.candidates.slice(0, 30))
    if (t.steps?.length) {
      out.steps = t.steps.slice(0, 10).map((s) => ({
        text: redactSensitivePatterns(s.text || '').slice(0, 120),
        ...(s.done !== undefined ? { done: s.done } : {}),
      }))
    }
    if (t.actionCard) {
      // 已应用的草稿只作回看，条目多时截短，免得占满单会话上限把更早的对话挤掉
      const diff = t.actionCard.completed ? (t.actionCard.payload as { diffPayload?: { items?: unknown[] } } | undefined)?.diffPayload : undefined
      out.actionCard = redactDeep(diff?.items && diff.items.length > 50
        ? { ...t.actionCard, payload: { diffPayload: { ...diff, items: diff.items.slice(0, 50) } } }
        : t.actionCard)
    }
    if (typeof t.reasoningTimeMs === 'number' && t.reasoningTimeMs > 0) {
      out.reasoningTimeMs = t.reasoningTimeMs
    }
    if (t.toolCalls?.length) out.toolCalls = redactDeep(t.toolCalls.slice(0, 12))
    if (t.toolResults?.length) {
      out.toolResults = t.toolResults.slice(0, 12).map((r) => ({
        toolCallId: r.toolCallId,
        name: r.name,
        resultText: redactSensitivePatterns(r.resultText || '').slice(0, 1200),
        ...(r.status ? { status: r.status } : {}),
      }))
    }
    if (t.preToolContent) out.preToolContent = redactSensitivePatterns(t.preToolContent).slice(0, 2000)
    if (t.suggestedReplies?.length) out.suggestedReplies = t.suggestedReplies.slice(0, 6).map((r) => redactSensitivePatterns(r))
    return out
  }

  let turns = session.turns.slice(-MAX_TURNS_PER_SESSION).map(pruneTurn)
  const utf8Len = (s: string) => new TextEncoder().encode(s).length
  // 严格低于服务端 256 KiB 上限，防止超长卡片 payload 整批拒写
  while (utf8Len(JSON.stringify(turns)) > CLOUD_MAX_TURNS_BYTES && turns.length > 1) {
    turns = turns.slice(1)
  }
  if (utf8Len(JSON.stringify(turns)) > CLOUD_MAX_TURNS_BYTES) {
    turns = turns.map((t) => ({
      id: t.id,
      role: t.role,
      content: (t.content || '').slice(0, 4000),
      timestamp: t.timestamp,
      ...(t.candidates?.length ? { candidates: t.candidates.slice(0, 10) } : {}),
    }))
  }

  return {
    id: session.id,
    title: redactSensitivePatterns(session.title || '').slice(0, 120),
    ...(session.titleUpdatedAt ? { titleUpdatedAt: session.titleUpdatedAt } : {}),
    turns,
    createdAt: session.createdAt || session.updatedAt || Date.now(),
    updatedAt: session.updatedAt || Date.now(),
    deletedAt: null,
  }
}

/** 更新会话的聊天记录与标题 */
export function updateSession(
  sessionId: string,
  turns: ChatTurn[],
  customTitle?: string,
): AiChatSession[] {
  const scope = scopeOf(sessionId)
  // 已离开私密空间：迟到的私密回答直接丢弃
  if (scope === 'vault' && !_vault) return loadSessions()
  const all = loadSessions(scope)
  const idx = all.findIndex((s) => s.id === sessionId)
  const now = Date.now()
  const hasLoadingTurn = turns.some((t) => t.loading === true)

  if (idx > -1) {
    const cur = all[idx]
    const title = customTitle || (isDefaultSessionTitle(cur.title) && turns.length > 0 ? extractSessionTitle(turns[0].content) : cur.title)
    all[idx] = {
      ...cur,
      title,
      turns: turns.slice(-MAX_TURNS_PER_SESSION),
      updatedAt: now,
    }
  } else {
    const title = customTitle || (turns.length > 0 ? extractSessionTitle(turns[0].content) : '')
    all.unshift({
      id: sessionId,
      title,
      turns: turns.slice(-MAX_TURNS_PER_SESSION),
      createdAt: now,
      updatedAt: now,
      ...(scope === 'vault' ? { space: 'vault' as const } : {}),
    })
  }

  saveSessions(all, scope)
  if (scope !== 'vault' && turns.length > 0) {
    markSessionDirty(sessionId)
    if (!hasLoadingTurn) scheduleAiSync()
  }
  return scope === scopeNow() ? all : loadSessions()
}

/**
 * 手动重命名会话。
 * - 空标题 = 交还给自动命名（丢弃自定义标题，重新由首条提问提炼），而不是留一个空壳；
 * - 不动 updatedAt：改名不是「有新内容」，历史列表不该因此重排；
 * - 返回重新排序后的全量列表，供调用方直接回写响应式状态。
 */
export function renameSession(
  sessionId: string,
  title: string,
  fallbackQuery?: string,
): AiChatSession[] {
  const all = loadSessions()
  const idx = all.findIndex((s) => s.id === sessionId)
  if (idx === -1) return all
  const cur = all[idx]
  const clean = title.trim().replace(/\s+/g, ' ')
  const firstUserTurn = cur.turns.find((t) => t.role === 'user')
  // 磁盘 turns 已被 saveSessions 截断到最近 30 轮且全部脱敏，拿不到「真正的首问」；
  // 调用方传入内存中的首问（未脱敏、未截断）优先，避免长会话/含密钥时标题错乱。
  const query = fallbackQuery || firstUserTurn?.content || ''
  const next = clean ? truncateCodePoints(clean, 60) : extractSessionTitle(query)
  all[idx] = { ...cur, title: next, titleUpdatedAt: Date.now() }
  saveSessions(all)
  if (cur.turns.length > 0 && cur.space !== 'vault') {
    markSessionDirty(sessionId)
    scheduleAiSync()
  }
  return loadSessions()
}

/**
 * 会话退回草稿：清空消息与标题（首问被撤回后用）。
 * 标题是从已撤回的首问提炼的，留着会让历史里出现「有标题、0 条消息」的空壳，
 * 且重新提问时因标题非默认而不再按新首问命名。会话不存在时原样返回。
 */
export function resetSessionToDraft(sessionId: string): AiChatSession[] {
  const all = loadSessions()
  const idx = all.findIndex((s) => s.id === sessionId)
  if (idx === -1) return all
  const cur = all[idx]
  const now = Date.now()
  all[idx] = { ...cur, title: '', turns: [], updatedAt: now }
  saveSessions(all)
  if (cur.turns.length > 0 && cur.space !== 'vault') {
    markSessionsDeleted([{ id: sessionId, deletedAt: now }])
    scheduleAiSync()
  }
  return all
}

/** 删除指定会话 */
export function deleteSessionById(sessionId: string): AiChatSession[] {
  const prev = loadSessions()
  const target = prev.find((s) => s.id === sessionId)
  const all = prev.filter((s) => s.id !== sessionId)
  saveSessions(all)
  if (target && target.space !== 'vault' && target.turns.length > 0) {
    markSessionsDeleted([{ id: sessionId, deletedAt: Date.now() }])
    scheduleAiSync()
  }
  if (getCurrentSessionId() === sessionId) {
    if (all.length > 0) {
      setCurrentSessionId(all[0].id)
    } else {
      if (scopeNow() === 'vault') _vaultCur = ''
      else safeSetItem(K_AI_CUR_SESSION, '')
    }
  }
  return all
}

/** 清空全部会话（localOnly=true 时仅清本机缓存与游标，不删除云端副本，供登出使用） */
export function clearAllSessions(opts?: { localOnly?: boolean }): void {
  if (scopeNow() === 'vault' && !opts?.localOnly) {
    saveSessions([])
    _vaultCur = ''
    return
  }
  if (opts?.localOnly) {
    resetAiSyncState()
  } else {
    const prev = loadSessions()
    const now = Date.now()
    const targets = prev
      .filter((s) => s.space !== 'vault' && s.turns.length > 0)
      .map((s) => ({ id: s.id, deletedAt: now }))
    if (targets.length > 0) {
      markSessionsDeleted(targets)
      scheduleAiSync()
    }
  }
  safeSetItem(K_AI_SESSIONS, JSON.stringify(opts?.localOnly ? [] : readDisk().filter((s) => s.space === 'vault')))
  safeSetItem(K_AI_CUR_SESSION, '')
}
