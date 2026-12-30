/**
 * claimCheck.ts — 核对「模型说改好了」与「本轮真的改了」是否一致（纯函数）
 *
 * 模型偶尔一个工具都不调就回「5 个网站都已存入」（2026-12-29 线上录屏 4 次里出现 1 次）。
 * 提示词已写明不许这样说，仍会发生，所以由程序核对。
 *
 * 判定从严，宁可漏判不可误伤：误判会让模型去做用户没要求的写入。必须同时满足
 *   1. 用户这句话是在要求改书签库，或是对上一条方案的确认；
 *   2. 回复里有「已保存 / 已添加 / 已删除」这类完成句，且不是假设、否定、待确认或复述以前的事；
 *   3. 本轮没有任何一次写操作成功。
 */
import { PROPOSE_ONLY_TOOLS, type ToolExecStatus } from './toolResult.js'

/** 会真正改动书签库的工具（切主题、换视图不算） */
const LIBRARY_WRITE_TOOLS = new Set([
  'manage_bookmarks',
  'manage_categories',
  'manage_tags',
  'manage_workspaces',
  'batch_tag_bookmarks',
  'merge_duplicates',
])

type ToolOutcome = { name: string; status?: ToolExecStatus; resultText?: string }

/** 是否有写操作真正落地 */
export function hasExecutedWrite(results: readonly ToolOutcome[] | undefined): boolean {
  return !!results?.some((r) => LIBRARY_WRITE_TOOLS.has(r.name) && r.status === 'executed')
}

// ── 用户这句话是不是在要求改动 ──
const ZH_REQUEST = /存(?!在|储)|收藏|收录|收进|加入|加到|加进|加上|添加|新增|新建|创建|建[个一好]|归类|归到|归入|放[进到入]|移[到动除至入]|删|清空|合并|重命名|改名|改成|改为|更新|修改|置顶|恢复|还原|标签|补[齐全上]|整理/
const EN_REQUEST = /\b(?:save|add|bookmark|store|put|delete|remove|move|create|rename|merge|update|tag|pin|restore|organi[sz]e)\b/i
/** 问「存了吗 / 有没有存」：据实回答以前的事，不是新要求 */
const STATUS_QUESTION = /(?:了|过|好|完|成功|进去)\s*(?:吗|么|没)|有没有|是不是|是否|^\s*(?:did|have|has|is|are|was|were)\b/i
const LOOKUP_QUESTION = /哪些|哪个|什么|多少|几个|怎么|如何|为什么|为啥|^\s*(?:what|which|how|why|when|where|show|list)\b/i
const CONFIRMATION = /^\s*(?:好|可以|行|是的|对|嗯|确认|同意|执行|按|就|继续|开始|没问题|来吧|全部|都要|ok|okay|yes|yep|sure|go|do it|confirm|proceed|please do)/i

function asksForWrite(userText: string, previousTurnWrote: boolean): boolean {
  const text = userText.replace(/内存|库存|缓存|现存/g, '').trim()
  if (STATUS_QUESTION.test(text)) return false
  if (LOOKUP_QUESTION.test(text) && !/[把将]/.test(text)) return false
  if (ZH_REQUEST.test(text) || EN_REQUEST.test(text)) return true
  // 「好的」只有接在还没动手的方案后面才算要求执行；上一轮已经做完时，回复多半是在复述
  return !previousTurnWrote && text.length <= 24 && !/谢|thank/i.test(text) && CONFIRMATION.test(text)
}

// ── 回复里有没有「已经做完」的说法 ──
const VERB = '(?:存入|存进|存到|存好|保存|收藏|收录|收进|加入|加进|加到|添加|新增|新建|创建|建好|归入|归类|放进|放入|放到|移动|移到|移至|移入|删除|删掉|移除|清空|合并|重命名|改名|改成|改为|更新|修改|置顶|恢复|还原|打上|打好|补上|补全|补齐|写入)'
/** 「已保存的书签」是修饰语，「已经保存过了」说的是以前 */
const NOT_ATTR = '(?!过|的)'
const ZH_CLAIMS = [
  new RegExp(`(?:已|成功)[^，,]{0,40}?${VERB}${NOT_ATTR}`),
  new RegExp(`已[^，,]{0,30}[，,]\\s*(?:并|都|全部|统一|一起)*(?:存入|存进|保存到|保存在|加入|添加到|归入|放进|放入)${NOT_ATTR}`),
  new RegExp(`${VERB}[^，,]{0,30}?(?:成功|完成|完毕|好了|好啦|了\\s*(?:$|[，,。！!~|]))`),
  new RegExp(`(?:我|帮[你您]|[为给][你您])[^，,]{0,20}?${VERB}了`),
]
const EN_CLAIM = /\b(?:i|i['’]ve|all|been|were|was|are now|is now|successfully|already|done)\b[^.\n]{0,60}?\b(?:saved|added|bookmarked|deleted|removed|moved|created|renamed|merged|updated|tagged|pinned|restored)\b|\b(?:saved|added|deleted|removed|moved|created|renamed|merged|updated) successfully\b/i

/** 同一分句里出现这些词：还没做、做不了、要等用户操作，或在说用户自己做过的事、个人记忆 */
const ZH_NOT_DONE = /没有|没能|还没|尚|未(?!分类)|无法|不能|不会|可以|可供|能够|想要|需要|建议|待|准备|即将|将会|正在|请|点击|点「|记忆|偏好|记住|[你您](?:已|曾|之前|早)|(?:库|书签)[里中内]已经?(?:收藏|保存)/
/** 同一句话的前文出现这些词：假设，或复述以前的事 */
const ZH_CONTEXT = /如果|要是|假如|一旦|(?:之前|刚才|上次|上一[轮次条]|此前|先前|早先)(?!的|说|提|列|给|视频|那)/
const EN_NOT_DONE = /\b(?:not|if|once|when|after|can|could|will|would|should|earlier|previously|before|your saved|you have)\b|n['’]t\b|\byou['’]ve\b/i
const AWAITING = /确认(?:后|卡|按钮)|待确认|预览|草稿|卡片上|点.{0,6}卡片|\bconfirm|\bpreview\b|\bcard\b/i

/** 回复是否宣称改动已经完成 */
export function claimsWriteDone(reply: string): boolean {
  const text = reply.replace(/```[\s\S]*?(?:```|$)/g, '\n').replace(/<!--[\s\S]*?(?:-->|$)/g, '\n').replace(/[*_`]/g, '')
  for (const sentence of text.match(/(?:[^。！!？?；;\n.]|\.(?!\s|$))+[。！!？?；;.]?/g) ?? []) {
    if (/[？?]$/.test(sentence) || AWAITING.test(sentence)) continue
    for (const re of ZH_CLAIMS) {
      const m = re.exec(sentence)
      if (!m) continue
      const upTo = sentence.slice(0, m.index + m[0].length)
      const clause = upTo.slice(Math.max(upTo.lastIndexOf('，', m.index), upTo.lastIndexOf(',', m.index)) + 1)
      if (!ZH_NOT_DONE.test(clause) && !ZH_CONTEXT.test(upTo)) return true
    }
    const en = EN_CLAIM.exec(sentence)
    if (en && !EN_NOT_DONE.test(sentence.slice(0, en.index + en[0].length))) return true
  }
  return false
}

/**
 * 回复与实际不符时该怎么处理：
 *   retry  = 一次写工具都没调过，值得让模型补调用；
 *   notice = 调过但都没成功（模型已见过真实结果），只如实提示用户；
 *   null   = 没有问题。
 */
export function checkWriteClaim(input: {
  userText: string
  reply: string
  /** 本轮到目前为止的全部工具结果 */
  results?: readonly ToolOutcome[]
  /** 上一条助手回复里已有写操作落地 */
  previousTurnWrote?: boolean
}): 'retry' | 'notice' | null {
  const results = input.results ?? []
  if (hasExecutedWrite(results)) return null
  if (!asksForWrite(input.userText, !!input.previousTurnWrote) || !claimsWriteDone(input.reply)) return null
  const attempted = results.filter((r) => LIBRARY_WRITE_TOOLS.has(r.name) || PROPOSE_ONLY_TOOLS.has(r.name))
  if (!attempted.length) return 'retry'
  // 「库里已有这个网页」：没有重复添加，说「都已保存」并不算错；已请用户点卡片确认的也不用再提示
  if (attempted.some((r) => /已有|已存在/.test(r.resultText || '')) || /卡片|确认|\bcard\b|\bconfirm/i.test(input.reply)) return null
  return 'notice'
}
