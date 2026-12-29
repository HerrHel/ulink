/**
 * useAiChatAgent.ts — AI Agent 工具执行分发（自 useAiChat.ts 的 handleAiSubmit 内嵌
 * runAgentToolCall 纯搬运抽出为可注入依赖的工厂）
 * 职责：模型 Tool Calling 的单一分发点，首轮与续轮工具链共用同一分发（防多轮复刻同类分支）。
 * 入参显式携带 assistantTurn 与 controller（等同原闭包捕获的同名变量），行为与拆分前逐字一致。
 */
import { dispatchSiteCommand, batchTagBookmarks } from '../../lib/ai/siteCommander.js'
import { mergeDuplicateBookmarks } from '../../lib/ai/siteActions.js'
import {
  executeManageCategories,
  executeManageTags,
  executeManageBookmarks,
  executeManageWorkspaces,
  executeManageSettings,
} from '../../lib/ai/universalAgent.js'
import { createTaskDagPlan } from '../../lib/ai/taskPlanner.js'
import { createDedupDraftDiff } from '../../lib/ai/draftDiff.js'
import { findDuplicateCandidates } from '../../lib/ai/localClustering.js'
import { preparePasswordCompare } from '../../lib/ai/mergeBookmarks.js'
import { buildDagPlanActionCard, buildDraftDiffActionCard } from '../../lib/ai/siteHitl.js'
import { fetchPageContent } from '../../lib/ai/pageReader.js'
import {
  fetchVideoExtractServer,
  isVideoPlatformUrl,
  buildVideoContentText,
  videoSourceLabel,
} from '../../lib/ai/videoExtract.js'
import { isPrivateUrl } from '../../lib/ai/urlGuard.js'
import { isKnownUrl } from '../../lib/ai/urlProvenance.js'
// 硬编码失败文案统一取自 toolResult 登记常量，与状态判定兜底同源，保证失败不报成功
import { HARDCODED_NOT_EXECUTED_TEXTS, DYNAMIC_NOT_EXECUTED_PREFIX, HITL_GATED_MARK } from '../../lib/ai/toolResult.js'


import type { useI18n } from '../../i18n/index.js'
import type { useDataStore } from '../../stores/data.js'
import type { useUIStore } from '../../stores/ui.js'
import { useAppStore } from '../../stores/app.js'
import type { ChatTurn } from '../../lib/ai/chatSessions.js'
import { openTabVideo } from '../../lib/ai/openTabVideo.js'

/**
 * 模型产出的工具参数 → 执行器参数类型（信任边界上唯一的一处断言）。
 * 参数来自大模型、形态不可信：各 executeManage* 执行器内部按 action 逐字段做运行时校验，
 * 这里只负责把「未知 JSON」交给对应执行器，不再用 any 抹掉类型。
 */
function toolArgs<F extends (params: never, ...rest: never[]) => unknown>(args: unknown): Parameters<F>[0] {
  return (args && typeof args === 'object' ? args : {}) as Parameters<F>[0]
}

/** plan_task_dag 的原始步骤（模型输出，字段全部可缺） */
interface RawDagStep {
  id?: string
  title?: string
  desc?: string
  actionName?: string
  actionArgs?: Record<string, unknown>
  dependsOn?: unknown
}

/**
 * #9 破坏性写工具门槛：模型参数里的 confirm:true 不算「用户确认」（可被 RAG 召回 /
 * 网页正文 / 附件全文里的注入指令伪造），必须经 UI 点击 actionCard 确认后由
 * confirmDestructiveTool() 登记一次性许可，否则一律拒绝执行、只生成待确认卡片。
 */
const DESTRUCTIVE_CONFIRMED = new Set<string>()

/** 稳定签名：按参数键排序后序列化，避免键序差异导致确认许可不匹配 */
function destructiveToolSignature(call: { name: string; arguments?: Record<string, any> }): string {
  let args = '{}'
  try {
    const a = call.arguments || {}
    const sorted: Record<string, unknown> = {}
    for (const k of Object.keys(a).sort()) sorted[k] = a[k]
    args = JSON.stringify(sorted)
  } catch { /* 参数不可序列化时签名退化，仍按 name 匹配 */ }
  return `${call.name}:${args}`
}

/** 判定一次工具调用是否属于「破坏性写」白名单 */
export function isDestructiveToolCall(call: { name: string; arguments?: Record<string, any> }): boolean {
  const action = call.arguments?.action
  if (call.name === 'manage_settings') return action === 'empty_trash' || action === 'export_data'
  if (call.name === 'manage_bookmarks') return action === 'delete' || action === 'move'
  // 2026-11-29 golden 评测 hitl-delete-category：删分类会把其下全部书签 / 工作台批量改挂，
  // 删标签会从所有书签上摘掉该属性，删工作台连带笔记正文——都是一句话即可触发的批量改动，
  // 与删书签同级，必须先出确认卡（仍可撤销，但不能让注入或口误直接落库）
  if (call.name === 'manage_categories' || call.name === 'manage_tags' || call.name === 'manage_workspaces') {
    return action === 'delete'
  }
  if (call.name === 'merge_duplicates') return call.arguments?.confirm === true
  if (call.name === 'export_data') return true // 旧独立导出工具
  return false
}

/**
 * 登记该调用的一次性许可（内部使用；UI 侧请调 executeConfirmedDestructiveTool）。
 * runAgentToolCall 执行时消费许可并放行。
 */
export function confirmDestructiveTool(call: { name: string; arguments?: Record<string, any> }): void {
  DESTRUCTIVE_CONFIRMED.add(destructiveToolSignature(call))
}

/**
 * #9：用户在破坏性操作的 actionCard 上点「确认」→ 直接执行同一个 tool call。
 *
 * 旧实现只登记许可并提示「请重新发送上一条指令」，把确认动作甩回给用户；这里改为
 * 确认即执行，语义与「模型续轮重发同一调用」完全一致（同一分发器、同一道门槛），
 * 只是不再需要用户手动重发。返回值为模型侧工具结果的同构文本：失败以
 * DYNAMIC_NOT_EXECUTED_PREFIX 开头，调用方据此判定成败。
 */
export async function executeConfirmedDestructiveTool(
  call: { name: string; arguments?: Record<string, any> },
  context: AiAgentToolContext,
  assistantTurn: ChatTurn,
): Promise<string> {
  confirmDestructiveTool(call)
  const runner = createAiAgentToolRunner(context)
  const controller = new AbortController()
  return runner(assistantTurn, controller, call)
}

/** 清空全部确认许可（新会话 / 停止生成 / 切换账号 / 测试复位） */
export function resetDestructiveConfirmations(): void {
  DESTRUCTIVE_CONFIRMED.clear()
}

/** 工具执行器依赖（由请求编排层注入） */
export interface AiAgentToolContext {
  ds: ReturnType<typeof useDataStore>
  ui: ReturnType<typeof useUIStore>
  t: ReturnType<typeof useI18n>['t']
  tN: ReturnType<typeof useI18n>['tN']
  /** 本次提问的标识：工具内部再调模型时沿用，整句话只扣一次次数 */
  turnId?: string
  /** 用户这句话的原文：核对模型给的参数有没有擅自缩小范围 */
  userText?: string
  /** 本会话里用户发过的内容（含附件与关联卡片的网址）：判断要读的网址是不是用户给的 */
  userTexts?: readonly string[]
}

function resolveAppStore() {
  try {
    if (typeof useAppStore === 'function') return useAppStore()
  } catch {
    // 兼容部分仅 mock 了 saveAppData 的测试沙箱
  }
  return { save: () => {} } as unknown as ReturnType<typeof useAppStore>
}

/**
 * 补齐范围以用户原话为准：只提了备注或只提了标签时才按单项补。
 * 模型常把「备注和标签」拆成两次调用，而一句话只跑一遍，照单项执行会漏掉另一半。
 */
function enrichField(field: unknown, userText = ''): string {
  const notes = /备注|简介|\bnotes?\b/i.test(userText)
  const tags = /标签|\btags?\b/i.test(userText)
  if (field === 'notes' && notes && !tags) return ' notes'
  if (field === 'tags' && tags && !notes) return ' tags'
  return ''
}

export function createAiAgentToolRunner(context: AiAgentToolContext) {
  const { ds, ui, t, tN } = context

  /**
   * deep_read_video 工具执行：平台深度解析已下线，统一引导用户使用「上传媒体解析」。
   */
  async function runDeepReadVideo(
    _assistantTurn: ChatTurn,
    _controller: AbortController,
    args: Record<string, any> | undefined,
  ): Promise<string> {
    const rawUrl = typeof args?.url === 'string' ? args.url.trim() : ''
    if (!rawUrl || !/^https?:\/\//i.test(rawUrl) || !isVideoPlatformUrl(rawUrl)) {
      return t('ai.deepReadNeedVideoUrl')
    }
    // 平台深度解析已下线：不再抓取第三方平台，统一引导用户上传授权文件
    return t('ai.deepUploadGuide')
  }

  // Agent 工具执行器：首轮与续轮工具链共用同一分发（单一分发点，防多轮复刻同类分支）
  const app = resolveAppStore()
  // 执行器每次提问新建一个：一句话只补齐一遍，续轮再调会白跑一遍并盖掉已有的预览卡片
  let enriched = false
  let organized = false
  /** 整理未分类：inbox_zero 与 preview_draft_diff 共用，带上本次提问的标识，整句话只扣一次 */
  const runInbox = async (assistantTurn: ChatTurn, controller: AbortController): Promise<string> => {
    if (organized) return `${DYNAMIC_NOT_EXECUTED_PREFIX}本次提问已经整理过一遍，预览卡片已生成。不要再次调用；请用户先确认卡片，剩余的在下一次提问里继续。`
    const siteRes = await dispatchSiteCommand('/inbox', {
      ds, ui, app,
      signal: controller.signal,
      turnId: context.turnId,
      onProgress: (done, total) => { assistantTurn._progressText = t('ai.enrichProgress', { done, total }) },
    })
    assistantTurn._progressText = undefined
    organized = !!siteRes.actionCard
    if (siteRes.actionCard) assistantTurn.actionCard = siteRes.actionCard
    return siteRes.reply
  }
  return async function runAgentToolCall(
    assistantTurn: ChatTurn,
    controller: AbortController,
    call: { name: string; arguments?: Record<string, any>; argsParseFailed?: boolean },
  ): Promise<string> {
    // 参数 JSON 解析失败：不执行任何副作用，如实回错误结果给模型（role:'tool'）
    if (call.argsParseFailed) return t('ai.toolResultArgsInvalid', { name: call.name })

    // #9：破坏性写工具门槛——未经本轮用户显式确认一律拒绝执行，只生成待确认卡片。
    if (isDestructiveToolCall(call) && !DESTRUCTIVE_CONFIRMED.delete(destructiveToolSignature(call))) {
      assistantTurn.actionCard = {
        type: 'custom',
        actionName: 'confirm_destructive_tool',
        title: `请确认操作：${call.name}`,
        desc: `模型请求执行「${call.name}」（${JSON.stringify(call.arguments || {}).slice(0, 200)}），该操作会删除/移动/导出数据；确认后才会真正执行。`,
        buttonText: '我已确认，执行',
        payload: { toolCall: { name: call.name, arguments: call.arguments } },
      }
      // 拒绝执行：以 DYNAMIC_NOT_EXECUTED_PREFIX 兜底，保证 inferToolExecStatus 判
      // not_executed（绝不误报 executed）；语义为 proposed（HITL 待确认），由 actionCard
      // 承载用户确认入口。模型据此不得宣称操作已完成，须提示用户点击卡片确认。
      return `${DYNAMIC_NOT_EXECUTED_PREFIX}该操作「${call.name}」需用户显式确认（proposed，已生成待确认卡片），未执行任何写操作。`
    }
    let resultText = ''
    if (call.name === 'audit_vault') {
      const siteRes = await dispatchSiteCommand('/health', { ds, ui, app, signal: controller.signal })
      if (siteRes.actionCard) assistantTurn.actionCard = siteRes.actionCard
      if (!assistantTurn.content) assistantTurn.content = siteRes.reply
      resultText = siteRes.reply
    } else if (call.name === 'inbox_zero') {
      resultText = await runInbox(assistantTurn, controller)
      if (!assistantTurn.content && !resultText.startsWith(DYNAMIC_NOT_EXECUTED_PREFIX)) assistantTurn.content = resultText
    } else if (call.name === 'enrich_bookmarks' && enriched) {
      resultText = `${DYNAMIC_NOT_EXECUTED_PREFIX}本次提问已经补齐过一遍，预览卡片已生成。不要再次调用；请用户先确认卡片，剩余的书签在下一次提问里继续。`
    } else if (call.name === 'enrich_bookmarks') {
      const field = enrichField(call.arguments?.field, context.userText)
      const rewrite = call.arguments?.rewrite === true && field !== ' tags' ? ' rewrite' : ''
      const siteRes = await dispatchSiteCommand('/enrich' + field + rewrite, {
        ds, ui, app,
        signal: controller.signal,
        turnId: context.turnId,
        onProgress: (done, total) => { assistantTurn._progressText = t('ai.enrichProgress', { done, total }) },
      })
      assistantTurn._progressText = undefined
      enriched = siteRes.success !== false
      if (siteRes.actionCard) assistantTurn.actionCard = siteRes.actionCard
      if (!assistantTurn.content) assistantTurn.content = siteRes.reply
      resultText = siteRes.success === false ? DYNAMIC_NOT_EXECUTED_PREFIX + siteRes.reply : siteRes.reply
    } else if (call.name === 'create_workspace') {
      const topic = call.arguments?.topic || t('ai.wsTopicDefault')
      assistantTurn.actionCard = {
        type: 'custom',
        actionName: 'create_topic_workspace',
        title: t('ai.wsCardTitle', { name: topic }),
        desc: tN('ai.wsCardDesc', (assistantTurn.candidates || []).length, { n: (assistantTurn.candidates || []).length }),
        buttonText: t('ai.wsCardButton'),
        payload: {
          topic,
          candidates: assistantTurn.candidates,
        },
      }
      resultText = tN('ai.toolResultWorkspaceCard', (assistantTurn.candidates || []).length, { topic, n: (assistantTurn.candidates || []).length })
    } else if (call.name === 'merge_duplicates') {
      const confirm = Boolean(call.arguments?.confirm)
      if (confirm) {
        const mergeRes = await mergeDuplicateBookmarks({ ds, ui, app, signal: controller.signal })
        resultText = mergeRes.message || t('aiCmd.mergeNone')
        if (!assistantTurn.content) assistantTurn.content = resultText
      } else {
        const siteRes = await dispatchSiteCommand('/dedup', { ds, ui, app, signal: controller.signal })
        if (siteRes.actionCard) assistantTurn.actionCard = siteRes.actionCard
        if (!assistantTurn.content) assistantTurn.content = siteRes.reply
        resultText = siteRes.reply
      }
    } else if (call.name === 'heal_deadlinks') {
      const target = call.arguments?.target
      if (target && target !== 'all') {
        const found = ds.bookmarks.some(
          (b) => !b.deletedAt && (b.id === target || b.title?.includes(target) || b.url?.includes(target))
        )
        if (!found) {
          resultText = HARDCODED_NOT_EXECUTED_TEXTS.deadlinkNotFound(target)
          return resultText
        }
      }
      const targetParam = target && target !== 'all' ? ` ${target}` : ''
      const siteRes = await dispatchSiteCommand(`/deadlink${targetParam}`, { ds, ui, app, signal: controller.signal })
      if (siteRes.actionCard) assistantTurn.actionCard = siteRes.actionCard
      if (!assistantTurn.content) assistantTurn.content = siteRes.reply
      resultText = siteRes.reply
    } else if (call.name === 'toggle_theme') {
      // 必填参数缺失/非法不静默兜底：如实回「未执行」，不伪报切换成功（约束：结果如实）
      const mode = call.arguments?.mode
      if (typeof mode !== 'string' || !mode.trim()) {
        resultText = t('ai.toolResultArgsRejected', { name: call.name })
      } else {
        const siteRes = await dispatchSiteCommand(`/theme ${mode}`, { ds, ui, app, signal: controller.signal })
        // 命令未命中（如非法枚举值）时 dispatch 返回 handled:false，同样不得伪报成功
        resultText = siteRes.handled && siteRes.reply
          ? siteRes.reply
          : t('ai.toolResultNotExecuted', { name: call.name })
      }
    } else if (call.name === 'change_view') {
      const layout = call.arguments?.layout
      if (typeof layout !== 'string' || !layout.trim()) {
        resultText = t('ai.toolResultArgsRejected', { name: call.name })
      } else {
        const siteRes = await dispatchSiteCommand(`/view ${layout}`, { ds, ui, app, signal: controller.signal })
        resultText = siteRes.handled && siteRes.reply
          ? siteRes.reply
          : t('ai.toolResultNotExecuted', { name: call.name })
      }
    } else if (call.name === 'export_data') {
      const format = call.arguments?.format === 'html' ? 'html' : 'json'
      const siteRes = await dispatchSiteCommand(`/export ${format}`, { ds, ui, app, signal: controller.signal })
      resultText = siteRes.handled && siteRes.reply
        ? siteRes.reply
        : t('ai.toolResultNotExecuted', { name: call.name })
    } else if (call.name === 'plan_task_dag') {
      const title = call.arguments?.title || t('ai.planDefaultTitle')
      const description = call.arguments?.description || ''
      const rawSteps = Array.isArray(call.arguments?.steps) ? call.arguments.steps : []
      const plan = createTaskDagPlan({
        title,
        description,
        steps: (rawSteps as RawDagStep[]).map((s, idx) => ({
          id: s.id || `step_${idx + 1}`,
          title: s.title || `步骤 ${idx + 1}`,
          desc: s.desc,
          actionName: s.actionName,
          actionArgs: s.actionArgs,
          dependsOn: Array.isArray(s.dependsOn) ? s.dependsOn : [],
        })),
      })
      assistantTurn.actionCard = buildDagPlanActionCard(plan)
      resultText = t('ai.toolResultDagPlanCreated', { title, count: plan.steps.length })
    } else if (call.name === 'preview_draft_diff') {
      const target = call.arguments?.target || 'inbox'
      if (target === 'dedup') {
        await preparePasswordCompare(ds.bookmarks)
        const dups = findDuplicateCandidates(ds.bookmarks)
        const diffPayload = createDedupDraftDiff({ duplicates: dups })
        assistantTurn.actionCard = buildDraftDiffActionCard(diffPayload)
        resultText = t('ai.toolResultDedupDiffCreated', { count: diffPayload.stats.total })
      } else {
        resultText = await runInbox(assistantTurn, controller)
      }
    } else if (call.name === 'read_webpage') {
      const url = call.arguments?.url
      if (!url || typeof url !== 'string' || !/^https?:\/\//i.test(url.trim())) {
        resultText = HARDCODED_NOT_EXECUTED_TEXTS.readInvalidUrl
      } else if (isPrivateUrl(url.trim())) {
        resultText = HARDCODED_NOT_EXECUTED_TEXTS.readPrivateBlocked
      } else if (
        !isKnownUrl(url.trim(), [context.userText ?? '', ...(context.userTexts ?? [])], (ds.bookmarks ?? []).map((b) => b.url)) &&
        !DESTRUCTIVE_CONFIRMED.delete(destructiveToolSignature(call))
      ) {
        // 网页正文 / 笔记里的注入指令能让模型把书签内容拼进网址再「读取」，请求一发出数据就泄露了。
        // 不是用户给的、书签里也没有的网址，先把完整网址摆给用户看。
        const shown = url.trim()
        assistantTurn.actionCard = {
          type: 'custom',
          actionName: 'confirm_destructive_tool',
          title: t('ai.readUrlConfirmTitle'),
          desc: t('ai.readUrlConfirmDesc', { url: shown.length > 500 ? `${shown.slice(0, 500)}…（${shown.length}）` : shown }),
          buttonText: t('ai.readUrlConfirmButton'),
          payload: { toolCall: { name: call.name, arguments: call.arguments } },
        }
        resultText = `${DYNAMIC_NOT_EXECUTED_PREFIX}该网址不是用户提供的，读取前${HITL_GATED_MARK}，已生成待确认卡片），没有访问该网址。`
      } else {
        const targetUrl = url.trim()
        if (!assistantTurn.steps) assistantTurn.steps = []
        const isVideo = isVideoPlatformUrl(targetUrl)
        assistantTurn.steps.push({
          text: isVideo ? `正在解析视频内容：${targetUrl}` : `正在读取网页正文：${targetUrl}`,
          done: true,
        })
        // 普通网页抓取兜底（视频平台解析失败时才走，仍如实回报失败原因）
        const readPlainPage = async (): Promise<string> => {
          const pageData = await fetchPageContent(targetUrl, { signal: controller.signal, timeoutMs: 9000, maxChars: 25000 })
          if (!pageData.success || !pageData.markdown) {
            return HARDCODED_NOT_EXECUTED_TEXTS.readFailed(pageData.error || '未能成功获取该网页正文内容')
          }
          return `网页标题：「${pageData.title || '无标题'}」\n\n正文摘要提取：\n${pageData.markdown.slice(0, 3200)}`
        }
        try {
          if (isVideo) {
            // 视频/图文平台：优先走 extract-video（服务端平台适配器 + yt-dlp 微服务），
            // 避免抖音这类强风控站点在网页读取上直接 502
            const video = await fetchVideoExtractServer(targetUrl, { signal: controller.signal })
            if (video?.quotaExceeded) {
              // 今日额度用完：不再降级抓取（否则等于绕过配额），如实告知用户
              resultText = t('ai.videoQuotaExceeded', video.quotaLimit != null ? { limit: video.quotaLimit } : {})
            } else {
              const videoText = video ? buildVideoContentText(video) : ''
              // 来源展示中文标签（不回显内部枚举）；degraded 必须披露「已降级为网页正文」
              const degradedHint = video?.degraded ? `\n\n${t('ai.videoDegradedNotice')}` : ''
              // 轻量解析完成后引导用户改用「上传媒体解析」做深度处理（不再依赖平台反爬/扩展）
              const uploadGuide = videoText ? `\n\n${t('ai.deepUploadGuide')}` : ''
              const openTab = videoText ? null : openTabVideo(targetUrl)
              resultText = videoText
                ? `视频内容解析（来源：${videoSourceLabel(video!.source)}）\n\n${videoText.slice(0, 3200)}${degradedHint}${uploadGuide}`
                : openTab
                  ? `${t('ai.videoFromOpenTab', { title: openTab.title })}\n\n标题：${openTab.title}\n简介：${openTab.description}`
                  : await readPlainPage()
            }
          } else {
            resultText = await readPlainPage()
          }
        } catch (fetchErr: unknown) {
          resultText = HARDCODED_NOT_EXECUTED_TEXTS.fetchException(
            (fetchErr instanceof Error && fetchErr.message) || '网络连接或服务异常',
          )
        }
      }
    } else if (call.name === 'deep_read_video') {
      // 视频深度解析（异步：口播 ASR + 画面网址 OCR）；失败/配额/登录一律如实回传
      resultText = await runDeepReadVideo(assistantTurn, controller, call.arguments)
    } else if (call.name === 'batch_tag_bookmarks') {
      const items = Array.isArray(call.arguments?.items) ? call.arguments.items : []
      if (items.length === 0) {
        resultText = HARDCODED_NOT_EXECUTED_TEXTS.batchTagEmpty
      } else {
        const res = await batchTagBookmarks(items, { ds, ui, app, signal: controller.signal })
        if (res.success && res.taggedCount > 0) {
          resultText = `${res.message}\n已打标明细：\n${res.details.map((d) => `• ${d.title}: [${d.tags.join(', ')}]`).join('\n')}`
          if (!assistantTurn.steps) assistantTurn.steps = []
          assistantTurn.steps.push({ text: `已完成 ${res.taggedCount} 个书签的标签写入`, done: true })
          assistantTurn.actionCard = {
            type: 'custom',
            actionName: 'batch_tag_bookmarks',
            title: `批量标签写入（${res.taggedCount} 个书签）`,
            desc: res.details.slice(0, 5).map((d) => `${d.title} → ${d.tags.join('、')}`).join('；') + (res.details.length > 5 ? ` 等共 ${res.taggedCount} 项` : ''),
            buttonText: '已完成打标',
            completed: true,
            payload: { items },
          }
        } else {
          resultText = `${DYNAMIC_NOT_EXECUTED_PREFIX}${res.message || HARDCODED_NOT_EXECUTED_TEXTS.batchTagNone}`
        }
      }
    } else if (call.name === 'manage_categories') {
      const res = await executeManageCategories(toolArgs<typeof executeManageCategories>(call.arguments), { ds, ui, app, signal: controller.signal })
      resultText = res.success ? res.message : `${DYNAMIC_NOT_EXECUTED_PREFIX}${res.message}`
      if (res.success) {
        if (!assistantTurn.steps) assistantTurn.steps = []
        assistantTurn.steps.push({ text: res.message, done: true })
      }
    } else if (call.name === 'manage_tags') {
      const res = await executeManageTags(toolArgs<typeof executeManageTags>(call.arguments), { ds, ui, app, signal: controller.signal })
      resultText = res.success ? res.message : `${DYNAMIC_NOT_EXECUTED_PREFIX}${res.message}`
      if (res.success) {
        if (!assistantTurn.steps) assistantTurn.steps = []
        assistantTurn.steps.push({ text: res.message, done: true })
      }
    } else if (call.name === 'manage_bookmarks') {
      const res = await executeManageBookmarks(toolArgs<typeof executeManageBookmarks>(call.arguments), { ds, ui, app, signal: controller.signal })
      resultText = res.success ? res.message : `${DYNAMIC_NOT_EXECUTED_PREFIX}${res.message}`
      if (res.success) {
        if (!assistantTurn.steps) assistantTurn.steps = []
        assistantTurn.steps.push({ text: res.message, done: true })
        if (res.data?.id) {
          assistantTurn.actionCard = {
            type: 'custom',
            actionName: 'manage_bookmarks',
            title: `书签「${res.data.title}」`,
            desc: res.data.url,
            buttonText: '已完成操作',
            completed: true,
            payload: call.arguments,
          }
        }
      }
    } else if (call.name === 'manage_workspaces') {
      const res = await executeManageWorkspaces(toolArgs<typeof executeManageWorkspaces>(call.arguments), { ds, ui, app, signal: controller.signal })
      resultText = res.success ? res.message : `${DYNAMIC_NOT_EXECUTED_PREFIX}${res.message}`
      if (res.success) {
        if (!assistantTurn.steps) assistantTurn.steps = []
        assistantTurn.steps.push({ text: res.message, done: true })
        if (res.data?.id) {
          assistantTurn.actionCard = {
            type: 'custom',
            actionName: 'create_topic_workspace',
            title: `工作台「${res.data.name}」`,
            desc: `包含 ${res.data.bookmarkIds?.length || 0} 个书签工具`,
            buttonText: '聚焦查看',
            completed: true,
            resultGid: res.data.id,
          }
        }
      }
    } else if (call.name === 'manage_settings') {
      const res = await executeManageSettings(toolArgs<typeof executeManageSettings>(call.arguments), { ds, ui, app, signal: controller.signal })
      resultText = res.success ? res.message : `${DYNAMIC_NOT_EXECUTED_PREFIX}${res.message}`
      if (res.success) {
        if (!assistantTurn.steps) assistantTurn.steps = []
        assistantTurn.steps.push({ text: res.message, done: true })
      }
    } else {
      resultText = t('ai.toolResultUnknown', { name: call.name })
    }
    return resultText
  }
}
