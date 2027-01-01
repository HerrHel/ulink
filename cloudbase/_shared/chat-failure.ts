/**
 * chat-failure.ts — ai-chat 没成功的请求记一条到 error_logs，后台「报错」里能看到原因
 *
 * 告警走表而不走日志：本环境函数日志进不了可检索的日志服务（同 daily-budget.ts）。
 * 只记停在哪一步、什么原因、等了多久；绝不记提问内容、回答或上游错误正文。
 * 隐私政策承诺错误日志里只有「匿名化的用户标识」：账号存成指纹，不要改成直接存 uid。
 */
import { createHash } from 'node:crypto'

/** 正常的拒绝（没登录、次数或额度用完、账号受限），界面已说明原因，不算失败 */
const EXPECTED = new Set(['login_required', 'account_banned', 'ai_trial_exhausted', 'quota_exceeded', 'daily_quota_exceeded', 'budget_exhausted'])

const REASONS: Record<string, string> = {
  client_disconnect: '用户停止或网络断开',
  aborted_by_client: '用户停止或网络断开',
  rate_limited: '一分钟内请求太多',
  rate_limit_rpc_failed: '数据库请求失败',
  ai_access_rpc_failed: '数据库请求失败',
  ai_access_exception: '数据库请求失败',
  reserve_rpc_failed: '数据库请求失败',
  reserve_exception: '数据库请求失败',
  upstream_non_2xx: '模型服务拒绝',
  upstream_timeout: '模型服务超时',
  upstream_stream_error: '模型服务中断',
}

export interface ChatOutcome {
  /** 进行到哪一步（中文，写进报错正文） */
  stage: string
  /** 最近一次告警的 errorKind；没有则按状态码说明 */
  errorKind: string | null
  status: number
  /** 模型服务返回的状态码（只在它拒绝时有） */
  upstreamStatus?: number | null
  clientAborted: boolean
  /** 已发给用户的字数 */
  outChars: number
  elapsedMs: number
}

/** 该记的返回报错正文与细节；成功、正常拒绝、看到内容后自己停下的返回 null */
export function describeFailure(o: ChatOutcome): { message: string; detail: string } | null {
  const aborted = o.clientAborted
  if (aborted ? o.outChars > 0 : o.status < 400) return null
  const kind = aborted ? 'client_disconnect' : o.errorKind || `http_${o.status}`
  if (EXPECTED.has(kind)) return null
  // 正文不带耗时等变化的数字：后台按正文归并计次
  const reason = Object.hasOwn(REASONS, kind) ? REASONS[kind] : '请求被拒'
  return {
    message: `[AI] 没有完成：${reason}（${kind}），停在「${o.stage}」`.slice(0, 300),
    detail: `耗时 ${Math.round(o.elapsedMs)} 毫秒，状态码 ${o.status}，${o.upstreamStatus ? `模型服务 ${o.upstreamStatus}，` : ''}已输出 ${o.outChars} 字`,
  }
}

const WINDOW_MS = 10 * 60_000
const MAX_PER_WINDOW = 10
const MAX_USERS = 500
const recent = new Map<string, { since: number; n: number }>()

/** 每个账号每 10 分钟最多记 10 条（按实例计），防止反复重试刷满报错表 */
export function allowFailureLog(uid: string, now = Date.now()): boolean {
  const hit = recent.get(uid)
  if (hit && now - hit.since < WINDOW_MS) return ++hit.n <= MAX_PER_WINDOW
  if (recent.size >= MAX_USERS) recent.clear()
  recent.set(uid, { since: now, n: 1 })
  return true
}

interface FailureDb {
  from: (table: string) => { insert: (row: Record<string, unknown>) => PromiseLike<{ error?: unknown }> }
}

/** 匿名化的用户标识：同一个人始终相同，能看出是几个人遇到，但读不出账号 */
export const anonymousId = (uid: string): string => 'anon:' + createHash('sha256').update('ai-chat-failure:' + uid).digest('hex').slice(0, 16)

/** 写入失败不影响主流程，返回是否写成功 */
export async function recordFailure(db: FailureDb, uid: string, outcome: ChatOutcome): Promise<boolean> {
  const f = describeFailure(outcome)
  if (!f || !allowFailureLog(uid)) return false
  try {
    const r = await db.from('error_logs').insert({
      user_id: anonymousId(uid),
      message: f.message,
      stack: f.detail,
      component: 'ai-chat',
      url: null,
      user_agent: null,
      ip_hash: null,
    })
    return !r.error
  } catch {
    return false
  }
}
