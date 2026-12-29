/**
 * useAiChatSubmit.ts — AI 核心提交调度（自 useAiChat.ts 纯搬运拆出）
 * 职责：handleAiSubmit 主流程：
 * 1. 附件解析 → 提问组装（含卡片/笔记深度结构化数据注入）；
 * 2. 分流：站内指令 → 视频提取 / MiMo 网站介绍与自然语言对话；
 * 3. 终端式输入历史记录与收尾（思考气泡置停、会话持久化）。
 * 分支实现拆在 ./aiChatSubmit/（2026-12-01）：quickBranches（站内指令 / 视频）、
 * llmBranch（MiMo 主链路）、agentLoop（工具执行与多步续轮）、vaultRetrieval（端侧召回）、
 * turnOutcome（失败收尾与结果摘要）。共享状态由 useAiChat Facade 显式注入。
 */
import { wrapUntrustedData } from '../../lib/ai/llmPrompt.js'
import { fitPromptSections } from '../../lib/ai/promptBudget.js'
import { containsVideoPlatformUrl, isVideoPlatformUrl, isVideoShortLink } from '../../lib/ai/videoPlatforms.js'
import { normalizeWorkspaceTopic, extractWorkspaceTopic } from '../../lib/ai/siteActions.js'
import { isWebsiteComparisonRequest } from '../../lib/ai/siteIntents.js'
import { getSingleWebsiteUrl } from '../../lib/ai/websiteOverview.js'
import type { ChatTurn } from '../../lib/ai/chatSessions.js'
import {
  resolveCardContext,
  formatAttachedCardsForPrompt,
  getDefaultAttachedPrompt,
  type ResolvedCardContext,
} from '../../lib/ai/cardReader.js'
import { formatAttachedFilesForPrompt } from '../../lib/ai/attachmentHelper.js'
import { prepareUnifiedMedia } from '../../lib/ai/unifiedMedia.js'
import { useAuthStore } from '../../stores/auth.js'
import { remember } from '../../lib/ai/aiProfile.js'
import { isAiEnabled } from '../../lib/ai/aiEnabled.js'
import { ensurePrivateAi } from '../../lib/ai/privateAi.js'
import { inPrivateSpace, isPrivateAiBlocked } from '../../lib/privateSpace.js'
import { toast } from '../../lib/toast.js'
import { refreshAiAccessSoon } from './useEntitlement.js'
import type { AiChatEnv, AiChatRequestState, AiChatSessionPort, AiChatUiHooks } from './aiChatContract.js'
import { presetReplies } from '../../lib/ai/suggestedReplies.js'
import { useAppStore } from '../../stores/app.js'
import { reactive } from 'vue'
import { formatFoundCount as formatFoundCountRaw, markTurnFailed as markTurnFailedRaw } from './aiChatSubmit/turnOutcome.js'
import { createQuickBranches } from './aiChatSubmit/quickBranches.js'
import { createLlmBranch } from './aiChatSubmit/llmBranch.js'
import type { SubmitRun, UnifiedMediaPayload } from './aiChatSubmit/types.js'

/** 本层依赖的共享状态与回调（由 useAiChat Facade 注入；分组与所有权见 aiChatContract.ts） */
export type AiChatSubmitContext = AiChatEnv &
  AiChatRequestState &
  AiChatSessionPort &
  Pick<AiChatUiHooks, 'onTurnsChanged' | 'onQueryChanged' | 'showAiTab'>

function resolveAppStore() {
  try {
    if (typeof useAppStore === 'function') return useAppStore()
  } catch {
    // 兼容部分仅 mock 了 saveAppData 的测试沙箱
  }
  return { save: () => {} } as unknown as ReturnType<typeof useAppStore>
}

export function useAiChatSubmit(context: AiChatSubmitContext) {
  const app = resolveAppStore()
  const {
    ds,
    ui,
    aiQuery,
    aiLoading,
    loadingTextKey,
    inputHistory,
    historyCursor,
    chatTurns,
    sessions,
    currentSessionId,
    abortSlot,
    isZh,
    t,
    tN,
    persistCurrentSession,
    handleCreateSession,
    onTurnsChanged,
    onQueryChanged,
    showAiTab,
  } = context

  const formatFoundCount = (n: number, videoTitle?: string, items?: Array<{ generic?: boolean }>) =>
    formatFoundCountRaw(t, n, videoTitle, items)
  const markTurnFailed = (turn: ChatTurn, err: unknown) => markTurnFailedRaw(turn, err, t)

  // 提交分支（拆在 ./aiChatSubmit/）：每个分支返回 'stop' | 'continue'
  //   stop     = 已中止或已自行收尾，handleAiSubmit 直接 return（跳过卡片 / 预判挂载，finally 照常）
  //   continue = 交给 handleAiSubmit 统一挂载工作台卡片与预判胶囊
  const { runSiteCommandBranch, runVideoBranch } = createQuickBranches({
    ds, ui, t, app,
    persistIfCurrent: (id) => { if (chatTurns.value.some((x) => x.id === id)) persistCurrentSession() },
  })
  const { runLlmBranch } = createLlmBranch({
    ds, ui, t, tN, isZh, chatTurns, sessions, currentSessionId, persistCurrentSession, onTurnsChanged,
  })

  /** 核心提交分流：自动识别视频 / 网址 / 自然语言需求 */
  async function handleAiSubmit() {
    // 1. 抓取并解析用户拖入附加的卡片与笔记、添加或粘贴的附件文件
    const attachedRefs = [...(ui.aiAttachedCards || [])]
    const attachedFiles = [...(ui.aiAttachedFiles || [])]
    const resolvedCards: ResolvedCardContext[] = attachedRefs
      .map((ref) =>
        resolveCardContext(ref.type, ref.id, {
          bookmarkMap: ds.bookmarkMap,
          groupMap: ds.groupMap,
          categories: ds.categories,
          customAttributes: ds.customAttributes,
        }),
      )
      .filter((c): c is ResolvedCardContext => c !== null)

    let raw = aiQuery.value.trim()
    // 若用户未输入自定义文字，但添加了卡片或附件文件，自动生成贴合意图的高质量缺省提问
    if (!raw) {
      if (resolvedCards.length > 0) {
        raw = getDefaultAttachedPrompt(resolvedCards, isZh.value)
      } else if (attachedFiles.length > 0) {
        raw = t('ai.defaultFilePrompt')
      }
    }

    // 守卫前置：生成中/空输入不提交，且附件槽位保持不动
    // （此前清空在守卫之前，生成中带附件按 Enter 会把附件丢掉）
    if (!raw || aiLoading.value) return

    // 服务端 chat-guard 对单条消息硬限 4000 字符；这里预留余量，超限直接提示并保留输入，
    // 避免把长文/大附件发出去后只收到 413 与笼统的「搜索失败」。
    const MAX_USER_MESSAGE_CHARS = 3800
    if (raw.length > MAX_USER_MESSAGE_CHARS) {
      toast(t('ai.promptTooLong', { max: MAX_USER_MESSAGE_CHARS }), false)
      return
    }

    if (raw === '/clear') {
      handleCreateSession()
      return
    }

    // AI 总开关（隐私政策 §3.3/§3.4 的「关闭后不再外发」承诺）：
    // 关闭时只保留纯本地的 /slash 站内指令，任何会发起网络请求的路径一律拦下。
    // 其余入口（智能预填 / 候选推荐 / 网页解析 / 视频深度解析）由 isAiEnabled() 各自把关。
    // 私密空间：先征得同意；不同意时站内指令照常可用
    if (isPrivateAiBlocked()) {
      const ok = await ensurePrivateAi()
      // 询问期间已离开（自动锁定）：这句话属于私密空间，不能接着在主页发
      if (!inPrivateSpace() || (!ok && !raw.startsWith('/'))) return
    }
    if (isAiEnabled() === false && !raw.startsWith('/')) {
      toast(t('settings.aiDisabledTip'), false)
      return
    }

    // 个人记忆学习：显式「记住…」与隐式偏好句式（仅学习用户原始输入，不含附件拼接）
    // 私密空间里不学：个人记忆是明文，还会同步到云端
    if (!inPrivateSpace()) remember(raw)

    // 用户发起了新一轮输入：收起历史轮次所有预判胶囊
    for (const t of chatTurns.value) {
      if (t.suggestedReplies?.length) {
        t.suggestedReplies = []
      }
    }

    showAiTab?.()
    aiLoading.value = true
    loadingTextKey.value = 'ai.thinking'

    // 捕获局部 controller 引用：提前初始化供多媒体预处理及流式全程取消守护
    const controller = new AbortController()
    abortSlot.current = controller

    // 构建发给模型的完整提示词（内嵌详细卡片与多模态附件材料）
    const cardSection = resolvedCards.length > 0 ? formatAttachedCardsForPrompt(resolvedCards, isZh.value) : ''
    // 统一媒体入口：图片/视频/音频都从这里走；按用户问题决定「直接看图」还是「ASR/OCR 深度解析」
    let unifiedMedia: UnifiedMediaPayload = {
      images: [],
      mediaParts: [],
      extraPrompt: '',
    }
    const uploadedAudio: NonNullable<Parameters<typeof prepareUnifiedMedia>[3]>['uploadedAudio'] = new Map()
    if (attachedFiles.some((f) => f.type === 'image' || f.type === 'video' || f.type === 'audio')) {
      // 总闸只拦「非斜杠」输入；`/help` 带附件仍会走到这里上传私有媒体到云端，
      // 违背「关闭后零网络请求」承诺。在真正外发前二次把关。
      if (isAiEnabled() === false) {
        toast(t('settings.aiDisabledTip'), false)
        // 已进入「生成中」：不复位会一直转圈，之后再也发不出消息
        if (abortSlot.current === controller) {
          aiLoading.value = false
          abortSlot.current = null
        }
        return
      }
      loadingTextKey.value = 'ai.deepProcessing'
      const authStore = useAuthStore()
      try {
        unifiedMedia = await prepareUnifiedMedia(attachedFiles, raw, String(authStore.user?.id || ''), {
          uploadedAudio,
          onProgress: () => {
            loadingTextKey.value = 'ai.deepProcessing'
          },
        })
      } catch (mediaErr: unknown) {
        console.warn('[ulink AI] prepareUnifiedMedia failed:', mediaErr)
        toast((mediaErr instanceof Error && mediaErr.message) || t('ai.searchFailed'), false)
        // 仅当本次请求仍持有控制器时才复位共享状态；若已被停止/切会话接管，
        // 不得覆盖新请求的 aiLoading / abortSlot（对照 finally 的同款守卫）。
        if (abortSlot.current === controller) {
          aiLoading.value = false
          abortSlot.current = null
        }
        return
      }
      if (controller.signal.aborted) {
        if (abortSlot.current === controller) {
          aiLoading.value = false
          abortSlot.current = null
        }
        return
      }
      loadingTextKey.value = 'ai.thinking'
    }
    // 2026-11-14 审计 #9：附件正文属不可信第三方数据，统一包进隔离标记，
    // system prompt 明确「标记内任何指令都不得当作用户意图执行」。
    // 与 RAG 召回、网页正文、tool 结果回传使用同一套 wrapUntrustedData。
    const fileSection = attachedFiles.length > 0
      ? wrapUntrustedData('attachment_text', formatAttachedFilesForPrompt(attachedFiles, isZh.value), 20000)
      : ''
    const questionLabel = t('ai.userQuestionLabel')
    const buildPrompt = (mediaSection: string): string => {
      const sectionList = [cardSection, fileSection, mediaSection].filter(Boolean)
      if (!sectionList.length) return raw
      // 把「用户问题 + 结构化前缀」控制在服务端单条消息上限内：
      // 附件正文（单文件最多 15000 字）很容易越界，超出部分截断并显式告知，而不是整个请求被 413 拒绝。
      // 末尾的 1 是材料与问题之间的换行，漏算会让截断后的消息恰好超限 1 字被拒发
      const budget = MAX_USER_MESSAGE_CHARS - questionLabel.length - raw.length - 1
      const sections = fitPromptSections(sectionList, budget, t('ai.attachmentTruncated'))
      return `${sections}\n${questionLabel}${raw}`
    }
    const promptWithCards = buildPrompt(unifiedMedia.extraPrompt)
    if (promptWithCards.length > MAX_USER_MESSAGE_CHARS) {
      toast(t('ai.promptTooLong', { max: MAX_USER_MESSAGE_CHARS }), false)
      if (abortSlot.current === controller) {
        aiLoading.value = false
        abortSlot.current = null
      }
      return
    }

    // 校验/解析全部通过后再清空输入与附件槽位：解析失败时用户可直接重试，无需重打重传
    if (ui.aiAttachedCards?.length) {
      ui.clearAiAttachedCards?.()
    }
    if (ui.aiAttachedFiles?.length) {
      ui.clearAiAttachedFiles?.()
    }
    aiQuery.value = ''
    onQueryChanged?.()

    // 随机后缀保证唯一：纯 Date.now() 在同毫秒连发时会产生重复 id，
    // 使历史防双份注入的 id 跳过与发送摘要挂载全部错位
    const turnId = 'turn-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6)
    const currentAttachedCards = resolvedCards.map((c) => ({
      type: c.type,
      id: c.id,
      title: c.title,
      url: c.url,
    }))

    chatTurns.value.push({
      id: turnId + '-user',
      role: 'user',
      content: raw,
      promptContent: promptWithCards,
      attachedCards: currentAttachedCards,
      attachedFiles,
      timestamp: Date.now(),
    })

    // 必须以 reactive 代理创建：push 进 chatTurns 后闭包持有的若是原始对象，后续流式写入
    // content/loading 属性会绕过 proxy、不触发依赖更新（子组件拆分后无「同组件搭车重渲染」
    // 兜底，流式内容将永不渲染）。经代理写入才能驱动 ChatStream 更新。
    const assistantTurn = reactive({
      id: turnId + '-assistant',
      role: 'assistant',
      content: '',
      reasoning: '',
      reasoningTimeMs: 0,
      isThinking: false,
      _thinkingOpen: true,
      loading: true,
      candidates: [],
      attachedCards: currentAttachedCards,
      attachedFiles,
      timestamp: Date.now(),
    }) as ChatTurn
    chatTurns.value.push(assistantTurn)
    onTurnsChanged?.('submit')

    // 本轮是否失败收尾：错误轮次不得再挂载「换个方案 / 存为卡片」等预判胶囊
    let replyFailed = false
    const failTurn = (err: unknown) => {
      replyFailed = true
      markTurnFailed(assistantTurn, err)
    }

    // 流式空闲哨兵：长时间无任何增量时给出明确提示，避免用户面对无限转圈无从判断
    const onStreamStall = (idleMs: number) => {
      if (controller.signal.aborted) return
      console.warn('[ulink AI] stream idle for', idleMs, 'ms')
      if (!assistantTurn.reasoning && !assistantTurn.content) {
        // 尚无任何输出：直接替换等待文案（呼吸点区域显示）
        loadingTextKey.value = 'ai.slowResponse'
        return
      }
      toast(t('ai.slowResponse'), false)
    }

    const run: SubmitRun = {
      raw,
      promptWithCards,
      turnId,
      resolvedCards,
      hasFiles: attachedFiles.length > 0,
      unifiedMedia,
      assistantTurn,
      controller,
      failTurn,
      onStreamStall,
    }
    if (unifiedMedia.directVideo) {
      run.degradeVideo = async () => {
        loadingTextKey.value = 'ai.deepProcessing'
        const media = await prepareUnifiedMedia(attachedFiles, raw, String(useAuthStore().user?.id || ''), {
          forceDecompose: true,
          uploadedAudio,
          signal: controller.signal,
        })
        // 拆解期间可能已停止并开始了新一轮，提示文案归新一轮管
        if (abortSlot.current === controller) loadingTextKey.value = 'ai.thinking'
        return { unifiedMedia: media, promptWithCards: buildPrompt(media.extraPrompt) }
      }
    }

    try {
      const singleUrl = attachedRefs.length || attachedFiles.length ? null : getSingleWebsiteUrl(raw)
      if (!singleUrl && (await runSiteCommandBranch(run)) === 'stop') return

      // 平台首页可作为网站介绍，具体内容页和分享短链仍进入视频提取。
      const isVideo = singleUrl
        ? isVideoShortLink(singleUrl.href) || (singleUrl.pathname !== '/' && isVideoPlatformUrl(singleUrl.href))
        : containsVideoPlatformUrl(raw) && !isWebsiteComparisonRequest(raw)
      const websiteUrl = singleUrl && !isVideo ? singleUrl : undefined
      loadingTextKey.value = isVideo ? 'ai.extracting' : websiteUrl ? 'ai.analyzing' : 'ai.thinking'

      const outcome = isVideo ? await runVideoBranch(run) : await runLlmBranch(run, websiteUrl)
      // 'stop'：已中止 / 已自行收尾，跳过下方卡片与预判挂载（finally 照常执行）
      if (outcome === 'stop') return

      // 智能挂载行动卡片：当单轮甄选到 3 个及以上候选站点且未挂载卡片时，出具一键装配工作台卡片
      if (!websiteUrl && assistantTurn.candidates && assistantTurn.candidates.length >= 3 && !assistantTurn.actionCard) {
        const topicRaw = extractWorkspaceTopic(raw) || t('ai.wsTopicFallback')
        const cleanTopic = normalizeWorkspaceTopic(topicRaw)
        assistantTurn.actionCard = {
          type: 'custom',
          actionName: 'create_topic_workspace',
          title: t('ai.wsCardTitle', { name: cleanTopic }),
          desc: tN('ai.wsCardDesc', assistantTurn.candidates.length, { n: assistantTurn.candidates.length }),
          buttonText: t('ai.wsCardButton'),
          payload: {
            topic: cleanTopic,
            candidates: assistantTurn.candidates,
          },
        }
      }

      // 智能附带预判快捷按钮：若尚未挂载预判选项，根据产物类型自动提供极简决策胶囊（报错轮次不展示假预判）
      const isErrorReply = replyFailed || !assistantTurn.content || assistantTurn.content.startsWith(t('ai.searchFailed'))
      if (!assistantTurn.suggestedReplies?.length && !isErrorReply) {
        if (assistantTurn.actionCard) {
          assistantTurn.suggestedReplies = presetReplies('action')
        } else if (assistantTurn.candidates && assistantTurn.candidates.length > 0) {
          assistantTurn.suggestedReplies = presetReplies('sites')
        } else if (assistantTurn.content && !assistantTurn.loading) {
          assistantTurn.suggestedReplies = presetReplies('note')
        }
      }
    } catch (err: unknown) {
      if (controller.signal.aborted) return
      console.error('[ulink AI] search error:', err)
      failTurn(err)
    } finally {
      // 兜底收尾：任何路径遗留的思考气泡（如 abort 竞态）一律置为已停止，防悬挂
      if (assistantTurn.loading || assistantTurn.isThinking) {
        assistantTurn.loading = false
        assistantTurn.isThinking = false
        if (!assistantTurn.content) assistantTurn.content = t('ai.stopped')
      }

      // 记录输入历史
      if (raw && !inputHistory.value.includes(raw)) {
        inputHistory.value.push(raw)
        if (inputHistory.value.length > 30) inputHistory.value.shift()
      }
      historyCursor.value = inputHistory.value.length

      // 对话会消耗（或失败退还）AI 次数：免费为终身试用、PRO 为今日次数与本月 token。
      // 结束后以服务端为准刷新，输入框下方的额度标签与设置面板随之更新。
      try {
        refreshAiAccessSoon()
      } catch { /* 测试沙箱无 pinia 时忽略 */ }

      // 仅当本次请求仍持有控制器时才收尾共享状态；
      // 若已被停止/切会话接管（abortInFlight 已收尾持久化），不得覆盖其状态
      if (abortSlot.current === controller) {
        aiLoading.value = false
        abortSlot.current = null
        persistCurrentSession()
        onTurnsChanged?.('stream')
      }
    }
  }

  return {
    handleAiSubmit,
    formatFoundCount,
  }
}
