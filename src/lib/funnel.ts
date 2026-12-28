/**
 * funnel.ts — 转化统计上报（只加总数）
 *
 * 发出去的只有事件名，不带账号、设备标识、网址或书签内容；服务端按「天 × 事件」累加总次数。
 * 同一台设备的去重标记只存本机（lv_funnel_v1），不上传。注册与付费由后台直接数账号与订单，这里不报。
 * 新增事件须同步 record_funnel_event 的白名单（最新见迁移 20261229000010）与隐私政策 1.3。
 */
import { invokeCbFunction } from './cloudbase.js'
import { isErrorReportingEnabled } from './errorReporter.js'
import { safeGetItem, safeSetItem } from './storageSafe.js'

export type FunnelEvent = 'visit' | 'first_save' | 'login_prompt' | 'auth_open' | 'purchase_open' | AiAdoptionEvent | ImportEvent

/** AI 整理未分类 / 补齐备注标签：出了方案、应用、撤销各多少，看结果有没有被采纳 */
export type AiAdoptionEvent = `${'organize' | 'enrich'}_${'plan' | 'apply' | 'undo'}`

/** 导入书签文件：导入了、其中带子文件夹的、子文件夹转成了标签的 */
export type ImportEvent = 'import_file' | 'import_nested' | 'import_nested_tags'

export const FUNNEL_KEY = 'lv_funnel_v1'
/** 这些事件一台设备终身只计一次，其余每天一次 */
const ONCE: ReadonlySet<FunnelEvent> = new Set(['first_save'])

function readMarks(): Partial<Record<FunnelEvent, string>> {
  try {
    const v: unknown = JSON.parse(safeGetItem(FUNNEL_KEY) || '{}')
    return v && typeof v === 'object' ? v : {}
  } catch {
    return {}
  }
}

/** 记下「已计过」；返回这次是否是新的 */
export function markFunnel(event: FunnelEvent): boolean {
  const marks = readMarks()
  const stamp = ONCE.has(event) ? '1' : new Date().toDateString()
  if (marks[event] === stamp) return false
  // 存不下标记就不报：否则每次打开都会重复计数
  return safeSetItem(FUNNEL_KEY, JSON.stringify({ ...marks, [event]: stamp }))
}

export function trackFunnel(event: FunnelEvent): void {
  // 本机开发、自动化测试与爬虫不计
  if (!isErrorReportingEnabled() || navigator.webdriver) return
  if (!markFunnel(event)) return
  void invokeCbFunction('report-error', { event }).catch(() => { /* 统计失败不打扰用户 */ })
}
