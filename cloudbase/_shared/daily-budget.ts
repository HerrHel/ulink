/**
 * daily-budget.ts — 云函数全局日预算（真源；2026-12-01，docs/CSP_ANTIABUSE_DESIGN.md §4.5 / D-5）
 *
 * 与身份无关的最后一道闸：按「函数 + 北京时间自然日」计数，触顶后该函数当天对所有人返回
 * 503 budget_exhausted，防止外呼 / 模型成本被刷爆（宁可当天不可用，也不无限花钱）。
 * 只统计已经通过身份与个人额度的请求，放在真正外呼之前调用。
 *
 * 告警：本环境函数日志进不了可检索的日志服务，所以每个函数每天第一次触顶时往 error_logs
 * 写一条 component='budget' 的记录，在错误日志里就能看到。
 * 阈值由各函数环境变量 <FN>_DAILY_BUDGET 覆盖；0 表示关闭。
 * 由 scripts/build-fn-assets.mjs 派生到各函数目录，**不要手改派生件**。
 */

export interface BudgetDb {
  rpc: (name: string, args: Record<string, unknown>) => Promise<{ data: unknown; error: unknown }>
  from?: (table: string) => { insert: (row: Record<string, unknown>) => Promise<{ error: unknown }> }
}

/** 窗口略大于 1 天；键里带日期 → 自然日固定桶 */
const BUDGET_WINDOW_SECS = 90000

/** 北京时间（UTC+8）自然日 */
export function shanghaiDay(now = Date.now()): string {
  return new Date(now + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** 解析阈值：未配置用默认值；非法值按默认值；0 / 负数 = 关闭 */
export function readDailyBudget(raw: string | undefined, fallback: number): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n)) return fallback
  return Math.max(0, Math.floor(n))
}

export type BudgetVerdict = 'ok' | 'exhausted' | 'error'

/**
 * 扣一次当日预算。limit <= 0 直接放行（关闭）。RPC 出错返回 'error'，调用方应 fail-closed（503）。
 */
export async function consumeDailyBudget(db: BudgetDb, fn: string, limit: number, now = Date.now()): Promise<BudgetVerdict> {
  if (!(limit > 0)) return 'ok'
  const day = shanghaiDay(now)
  try {
    const r = await db.rpc('consume_rate_limit', {
      p_key: `${fn}:budget:${day}`,
      p_limit: limit,
      p_window_secs: BUDGET_WINDOW_SECS,
    })
    if (r.error) return 'error'
    if (r.data === true) return 'ok'
  } catch {
    return 'error'
  }
  await alertOncePerDay(db, fn, limit, day)
  return 'exhausted'
}

/** 每个函数每天第一次触顶时写一条 error_logs（失败不影响主流程） */
async function alertOncePerDay(db: BudgetDb, fn: string, limit: number, day: string): Promise<void> {
  try {
    const first = await db.rpc('consume_rate_limit', {
      p_key: `${fn}:budget-alert:${day}`,
      p_limit: 1,
      p_window_secs: BUDGET_WINDOW_SECS,
    })
    if (first.error || first.data !== true || !db.from) return
    await db.from('error_logs').insert({
      user_id: null,
      message: `[budget] ${fn} 今日全局预算 ${limit} 已用尽（${day}），当天其余请求返回 503 budget_exhausted`,
      stack: null,
      component: 'budget',
      url: null,
      user_agent: null,
      ip_hash: null,
    })
  } catch {
    /* 告警失败不影响主流程 */
  }
}

/** 统一的 503 响应体 */
export const BUDGET_EXHAUSTED_BODY = Object.freeze({
  error: 'budget_exhausted',
  message: '今天的服务用量已达上限，请明天再试',
})
