/**
 * siteCommands/enrichAll.ts — 会员「连续补齐剩下的」：一轮接一轮自动补，直接写入，整批只算一次撤销。
 * - 每轮就是一次普通补齐（最多 300 条、一个 turnId、扣 1 次）；轮数不超过开始前告诉用户的那个数，不会多扣。
 * - 只补空缺：不重写已有备注，写入前再核对现状（enrichApply.ts）。
 * - 每轮之间核对空间 / 账号 / AI 开关，变了就停；停止或出错都保留已写入的部分，接着再点一次即可续上。
 */

import type { EnrichIntent } from '../siteIntents.js'
import { countEnrichPending, estimateEnrichRounds, planBatchEnrich } from '../batchEnrich.js'
import { createEnrichApplier } from '../enrichApply.js'
import { pushUndoAction, type UndoableAction } from '../siteUndoStack.js'
import { getDataOwner } from '../../dataOwner.js'
import { showConfirm } from '../../toast.js'
import { trackFunnel } from '../../funnel.js'
import { useUIStore } from '../../../stores/ui.js'
import { t, tN } from '../../../i18n/index.js'
import type { SiteCommandBlockCtx, SiteCommandResult } from './types.js'

/** 整次连续补齐最多新建的标签数：每轮各建几个会把标签栏撑满 */
export const MAX_NEW_TAGS_PER_RUN = 30
/** 限流 / 断网时等这么久再试一次（服务端按分钟限流） */
const RETRY_WAIT_MS = 61000

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) { resolve(); return }
    const timer = setTimeout(done, ms)
    function done() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', done)
      resolve()
    }
    signal?.addEventListener('abort', done, { once: true })
  })
}

export function enrichAllReply(opts: EnrichIntent): string {
  return t(opts.notes && opts.tags ? 'aiCmd.enrichAllBoth' : opts.notes ? 'aiCmd.enrichAllNotes' : 'aiCmd.enrichAllTags')
}

export async function runEnrichAll(ctx: SiteCommandBlockCtx, intent: EnrichIntent): Promise<SiteCommandResult> {
  const { ds, app, signal } = ctx
  const opts = { notes: intent.notes, tags: intent.tags }
  const base = { handled: true, action: 'enrich_bookmarks' }
  const total = countEnrichPending(ds, opts)
  if (!total) return { ...base, reply: t('aiCmd.enrichNone') }

  const space = useUIStore().curSpace
  const owner = getDataOwner()
  const moved = () => useUIStore().curSpace !== space || getDataOwner() !== owner
  const rounds = estimateEnrichRounds(ds, opts)
  const ok = await showConfirm(t('aiCmd.enrichAllConfirm', { n: total, k: rounds }))
  if (signal?.aborted || moved()) return { ...base, success: false, reply: t('ai.stopped') }
  if (!ok) return { ...base, success: false, reply: t('aiCmd.enrichAllCancelled') }

  const applier = createEnrichApplier(ds)
  const undo: UndoableAction = {
    type: 'draft_diff_apply',
    description: '',
    revert: () => {
      // 换到另一个空间时这些书签不在眼前，撤不了：留着，回来还能撤
      if (moved()) { pushUndoAction(undo); return t('aiCmd.enrichAllUndoElsewhere') }
      applier.revert()
      trackFunnel('enrich_undo')
      app.save()
      return tN('ai.undoDraftDiffRevert', applier.count())
    },
  }

  let reviewed = 0
  let unknown = 0
  let newTags = 0
  let error = ''
  let interrupted = false
  for (let round = 0; round < rounds && !error && !interrupted; round++) {
    if (!countEnrichPending(ds, opts)) break
    const turnId = 'enrich-' + crypto.randomUUID()
    const before = reviewed
    const runRound = () => planBatchEnrich(ds, opts, {
      signal,
      turnId,
      freshOnly: true,
      newTagLimit: Math.max(0, MAX_NEW_TAGS_PER_RUN - newTags),
      onProgress: (done) => ctx.onProgress?.(Math.min(before + done, total), total),
    })
    let plan = await runRound()
    // 一条都没处理成、原因又是暂时的：等一会儿再试，沿用同一个标识，不会重复扣次
    if (!plan.reviewed && plan.transient && !signal?.aborted && !moved()) {
      await wait(RETRY_WAIT_MS, signal)
      if (!signal?.aborted && !moved()) plan = await runRound()
    }
    if (moved()) { interrupted = true; break }
    reviewed += plan.reviewed
    unknown += plan.unknown
    newTags += plan.newTags.length
    const had = applier.count()
    for (const s of plan.suggestions) {
      const bm = ds.bookmarkMap[s.bookmark.id]
      if (bm && !bm.deletedAt) applier.apply(bm, { notes: s.notes, tags: s.tags }, false)
    }
    if (applier.count() > had) {
      const saved = await app.save()
      undo.description = tN('ai.undoDraftDiffDesc', applier.count())
      if (!had) {
        pushUndoAction(undo)
        trackFunnel('enrich_apply')
      }
      // 本机存不下就别再花次数
      if (saved === false) { error = t('aiCmd.enrichAllSaveFailed'); break }
    }
    interrupted = plan.aborted
    // 个别批次的暂时失败留到后面的轮次；整轮没结果或额度用完才停
    if (plan.error && (!plan.reviewed || !plan.transient)) {
      error = plan.error === 'disabled' ? t('aiCmd.inboxAiDisabled') : plan.error === 'empty' ? t('aiCmd.enrichEmptyReply') : plan.error
    }
  }

  const written = applier.count()
  if (!reviewed) {
    return { ...base, success: false, reply: interrupted ? t('ai.stopped') : t('aiCmd.enrichFailed', { reason: error }) }
  }
  const left = moved() ? 0 : countEnrichPending(ds, opts)
  const lines = [written ? tN('aiCmd.enrichAllDone', written) : t('aiCmd.enrichNoSuggestion'), '']
  if (newTags) lines.push(tN('aiCmd.enrichAllNewTags', newTags))
  if (unknown) lines.push(tN('aiCmd.enrichUnknownLine', unknown))
  if (interrupted) lines.push(t('aiCmd.enrichAllStopped'))
  if (error) lines.push(t('aiCmd.enrichPartFailedLine', { reason: error }))
  if (left) lines.push(tN('aiCmd.enrichAllLeft', left))
  if (written) lines.push('', t('aiCmd.enrichAllUndoTip'))
  return {
    ...base,
    keepOnAbort: true,
    steps: [{ text: tN('aiCmd.enrichStep', reviewed), done: !error }],
    reply: lines.join('\n'),
    suggestedReplies: left ? [enrichAllReply(intent)] : [],
  }
}
