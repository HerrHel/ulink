/**
 * aiChatSubmit/quickBranches.ts — 不走大模型主链路的三条提交分支（自 useAiChatSubmit.ts 拆出，行为不变）
 * 站内指令（命中即收尾）→ 视频平台链接（服务端解析）→ 纯网址（相似站点检索）。
 */
import { domain } from '../../../utils.js'
import { findSimilarWebsites, extractBookmarksFromVideo } from '../../../lib/ai/cloudAiClient.js'
import { dispatchSiteCommand } from '../../../lib/ai/siteCommander.js'
import { isAiEnabled } from '../../../lib/ai/aiEnabled.js'
import { presetReplies } from '../../../lib/ai/suggestedReplies.js'
import { toast } from '../../../lib/toast.js'
import type { AiSearchPreference } from '../../../types/ai.js'
import type { Ref } from 'vue'
import type { AiChatEnv } from '../aiChatContract.js'
import type { useAppStore } from '../../../stores/app.js'
import { formatFoundCount } from './turnOutcome.js'
import type { BranchOutcome, SubmitRun } from './types.js'

export interface QuickBranchDeps extends Pick<AiChatEnv, 'ds' | 'ui' | 't'> {
  app: ReturnType<typeof useAppStore>
  preferences: Ref<AiSearchPreference[]>
}

export function createQuickBranches({ ds, ui, t, app, preferences }: QuickBranchDeps) {
  /** 站内指令 / In-App Agent CLI（传 abort 信号：停止生成后不再执行命令副作用） */
  async function runSiteCommandBranch(run: SubmitRun): Promise<BranchOutcome> {
    const { raw, assistantTurn, controller } = run
    const siteCmd = await dispatchSiteCommand(raw, { ds, ui, app, signal: controller.signal })
    if (controller.signal.aborted) return 'stop'
    if (!siteCmd.handled) return 'continue'
    assistantTurn.loading = false
    assistantTurn.content = siteCmd.reply
    assistantTurn.steps = siteCmd.steps
    assistantTurn.actionCard = siteCmd.actionCard
    if (siteCmd.actionCard) {
      assistantTurn.suggestedReplies = presetReplies('action')
    }
    return 'stop'
  }

  /** 视频链接：服务端解析视频内的书签候选 + 文字源总结 */
  async function runVideoBranch(run: SubmitRun): Promise<BranchOutcome> {
    const { raw, assistantTurn, controller } = run
    // 服务端解析被挡下后会降级 fetchPageContentViaJina 把 URL 发给第三方，外发前二次把关
    if (isAiEnabled() === false) {
      toast(t('settings.aiDisabledTip'), false)
      return 'stop'
    }
    const res = await extractBookmarksFromVideo(raw, ds.categories, ds.customAttributes)
    if (controller.signal.aborted) return 'stop'
    assistantTurn.loading = false
    assistantTurn.candidates = res.bookmarks
    if (res.bookmarks.length === 0 && res.summary) {
      const titlePrefix =
        res.videoTitle &&
        !res.videoTitle.includes('404') &&
        !res.videoTitle.includes('视频去哪了') &&
        !res.videoTitle.includes('视频不见了')
          ? `**${res.videoTitle}**\n\n`
          : ''
      assistantTurn.content = `${titlePrefix}${res.summary}`
      assistantTurn.suggestedReplies = presetReplies('note')
    } else {
      assistantTurn.content = formatFoundCount(t, res.bookmarks.length, res.videoTitle, res.bookmarks)
      // 文字源总结（简介/字幕/评论区提炼）：带用户问题时为「回答提问」模式，标签随之切换，无则缺省
      if (res.summary) {
        const summaryLabel = res.question ? t('ai.videoAnswerLabel') : t('ai.videoSummaryLabel')
        assistantTurn.content += `\n\n**${summaryLabel}**\n${res.summary}`
      }
      if (res.bookmarks.length > 0) {
        assistantTurn.suggestedReplies = presetReplies('sitesShort')
      }
    }
    return 'continue'
  }

  /** 纯网址：相似站点检索 */
  async function runSimilarSitesBranch(run: SubmitRun): Promise<BranchOutcome> {
    const { raw, assistantTurn, controller } = run
    const res = await findSimilarWebsites(raw, domain(raw), preferences.value, ds.categories, ds.customAttributes)
    if (controller.signal.aborted) return 'stop'
    assistantTurn.loading = false
    assistantTurn.candidates = res
    assistantTurn.content = formatFoundCount(t, res.length, undefined, res)
    if (res.length > 0) {
      assistantTurn.suggestedReplies = presetReplies('sites')
    }
    return 'continue'
  }

  return { runSiteCommandBranch, runVideoBranch, runSimilarSitesBranch }
}
