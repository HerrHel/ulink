/**
 * aiChatSubmit/vaultRetrieval.ts — 本轮提问的端侧知识召回（自 useAiChatSubmit.ts 拆出）
 */
import { vaultRAG, queryVaultContext } from '../../../lib/ai/localRAG.js'
import { expandQueryTerms, shouldExpandQuery } from '../../../lib/ai/queryExpand.js'
import type { AiChatEnv } from '../aiChatContract.js'

/**
 * 端侧轻量混合 RAG：从全库毫秒级检索与本轮用户意图最高相关的书签与笔记片段。
 * 模糊查询的召回增强：本地召回薄弱（<3 条）时，让模型仅基于用户 query 生成概念扩展词
 * 并入检索词重查（书签库数据不出去，仅 query 经官方通道外发）。
 * expandQueryTerms 内部 fail-open，失败返回 [] 不阻塞主流程；shouldExpandQuery 挡掉
 * 与检索无关的提问（导出 / 删除 / 推荐 / 带网址），省一次串行请求与一次 AI 次数。
 */
export async function retrieveVaultKnowledge(
  deps: Pick<AiChatEnv, 'ds'> & { isZh: boolean },
  raw: string,
  controller: AbortController,
  requestTraceId: string,
): Promise<string | undefined> {
  try {
    // 万级规模时召回在常驻检索 Worker 内完成（主线程只发增量补丁），小库走主线程同一内核
    const { ds } = deps
    if (controller.signal.aborted ||
      (!ds.bookmarks.some(b => !b.deletedAt) && !ds.siblingGroups.some(g => !g.deletedAt))) return undefined
    const data = { bookmarks: ds.bookmarks, groups: ds.siblingGroups, categories: ds.categories, customAttributes: ds.customAttributes }
    const ragChunks = await queryVaultContext(raw, data)
    if (ragChunks.length < 3 && shouldExpandQuery(raw) && !controller.signal.aborted) {
      const terms = await expandQueryTerms(raw, { signal: controller.signal, isZh: deps.isZh, turnId: requestTraceId })
      if (terms.length > 0 && !controller.signal.aborted) {
        const expanded = await queryVaultContext(`${raw} ${terms.join(' ')}`, data)
        // 本地已召回优先，扩展结果去重补足至 10 条
        const seen = new Set(ragChunks.map((c) => c.id))
        for (const c of expanded) {
          if (ragChunks.length >= 10) break
          if (!seen.has(c.id)) {
            seen.add(c.id)
            ragChunks.push(c)
          }
        }
      }
    }
    if (!controller.signal.aborted && ragChunks.length > 0) {
      return vaultRAG.formatChunksForPrompt(ragChunks, 2200)
    }
  } catch (ragErr) {
    console.warn('[ulink AI] localRAG index/query failed:', ragErr)
  }
  return undefined
}
