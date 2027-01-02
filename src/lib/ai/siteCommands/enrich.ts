/**
 * siteCommands/enrich.ts — 指令块 9.3：批量补齐备注与标签 (/enrich, 补齐备注和标签)
 * 由 dispatchSiteCommand 命中 parseEnrichIntent 后按需加载（不占 AI 对话主分包）。
 * 出口路径：无可补项 / AI 失败 / 补齐草稿卡片。
 * 只出草稿不落盘，用户勾选确认后才写入（draftDiff.ts，可撤销）。
 */

import type { EnrichIntent } from '../siteIntents.js'
import { planBatchEnrich } from '../batchEnrich.js'
import { createEnrichDraftDiff } from '../enrichApply.js'
import { buildDraftDiffActionCard } from '../siteHitl.js'
import { enrichAllReply, runEnrichAll } from './enrichAll.js'
import { useEntitlement } from '../../../composables/domain/useEntitlement.js'
import { trackFunnel } from '../../funnel.js'
import { t, tN } from '../../../i18n/index.js'
import type { SiteCommandBlockCtx, SiteCommandResult } from './types.js'

export async function runEnrich(ctx: SiteCommandBlockCtx, opts: EnrichIntent): Promise<SiteCommandResult> {
  const isPro = useEntitlement().checkAiEnrichQuota().isPro
  if (opts.auto && isPro) return runEnrichAll(ctx, opts)
  const plan = await planBatchEnrich(ctx.ds, opts, { signal: ctx.signal, onProgress: ctx.onProgress, turnId: ctx.turnId })
  const base = { handled: true, action: 'enrich_bookmarks' }
  if (plan.total === 0) return { ...base, reply: t('aiCmd.enrichNone') }

  const reason = plan.error === 'disabled' ? t('aiCmd.inboxAiDisabled') : plan.error === 'empty' ? t('aiCmd.enrichEmptyReply') : plan.error
  if (plan.reviewed === 0) {
    return { ...base, success: false, reply: plan.aborted ? t('ai.stopped') : t('aiCmd.enrichFailed', { reason }) }
  }

  const more = plan.remaining > 0
  // 看过这一批的质量、应用之后，会员可以让剩下的自动做完
  const canAuto = more && isPro && !opts.rewrite
  const steps = [{ text: tN('aiCmd.enrichStep', plan.reviewed), done: !plan.error }]
  const tail: string[] = []
  if (plan.unknown > 0) tail.push(tN('aiCmd.enrichUnknownLine', plan.unknown))
  if (plan.aborted) tail.push(t('aiCmd.enrichStoppedLine'))
  if (plan.error) tail.push(t('aiCmd.enrichPartFailedLine', { reason }))
  if (more) tail.push(tN('aiCmd.enrichRemainingLine', plan.remaining))
  if (canAuto) tail.push(t('aiCmd.enrichAllHint'))
  if (opts.auto) tail.push(t('aiCmd.enrichAllProOnly'))
  // 续做的说法沿用这次的范围，点一下就接着补
  const next = more ? [t(opts.rewrite ? 'aiCmd.enrichNextRewrite' : opts.notes && opts.tags ? 'aiCmd.enrichNextBoth' : opts.notes ? 'aiCmd.enrichNextNotes' : 'aiCmd.enrichNextTags')] : []
  if (!plan.suggestions.length) {
    return { ...base, keepOnAbort: true, steps, reply: [t('aiCmd.enrichNoSuggestion'), '', ...tail].join('\n'), suggestedReplies: next }
  }

  const diff = createEnrichDraftDiff(plan.suggestions)
  if (next.length) diff.nextReplies = canAuto ? [enrichAllReply(opts), ...next] : next
  trackFunnel('enrich_plan')
  const lines = [tN('aiCmd.enrichPlanHeader', plan.suggestions.length), '']
  const notes = plan.suggestions.filter((s) => s.notes).length
  const tags = plan.suggestions.filter((s) => s.tags).length
  const overwrite = diff.items.filter((i) => !i.selected).length
  if (notes) lines.push(tN('aiCmd.enrichNotesLine', notes))
  if (tags) lines.push(tN('aiCmd.enrichTagsLine', tags))
  if (plan.newTags.length) lines.push(t('aiCmd.enrichNewTagsLine', { list: plan.newTags.join(t('msg.listSeparator')) }))
  if (overwrite) lines.push(tN('aiCmd.enrichOverwriteLine', overwrite))
  return {
    ...base,
    keepOnAbort: true,
    steps,
    reply: [...lines, ...tail, '', t('aiCmd.enrichCta')].join('\n'),
    actionCard: buildDraftDiffActionCard(diff),
    suggestedReplies: more ? next : [t('ai.reply.doIt')],
  }
}
