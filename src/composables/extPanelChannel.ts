/**
 * extPanelChannel.ts — 主站 → 扩展外壳的发送通道（侧边栏模式）
 *
 * 单独成模块，供 useExtPanel（握手、收藏状态）与 useExtCredentials（保存网站密码）共用，避免循环依赖。
 * 只向已确认的扩展 origin 发送；含网址或用户数据的消息绝不用 '*'。
 */
import { buildOutboundMessage, type ExtOutboundMessage } from '../lib/extPanel.js'

let _parentOrigin: string | null = null

export function getParentOrigin(): string | null { return _parentOrigin }
export function setParentOrigin(origin: string | null): void { _parentOrigin = origin }

/**
 * 发给扩展外壳。allowWildcard 只给不含任何数据的握手用（Firefox 没有 ancestorOrigins，
 * 第一条入站消息之前不知道父 origin）。
 */
export function postToExtension(msg: ExtOutboundMessage, allowWildcard = false): void {
  const target = _parentOrigin || (allowWildcard ? '*' : null)
  if (!target) return
  try { window.parent.postMessage(buildOutboundMessage(msg), target) } catch { /* 父页面已关闭 */ }
}
