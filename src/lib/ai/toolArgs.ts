/**
 * toolArgs.ts — 清理模型工具参数里混入的标记残留
 *
 * 部分模型内部用 `<url>…</url>` 这类标记写工具参数，再由服务商转成 JSON；转换偶尔切错位置，
 * 标记就留在参数值里（2026-12-30 实测：书签标题存成了「Coolors</url>」）。
 * 只认工具参数名与调用外壳的标记，且只清开头、结尾，标题里正常出现的 `Vec<T>`、`<div>` 不动。
 */
import { ULINK_AGENT_TOOLS, type AgentToolParamProperty } from './tools.js'

const names = new Set(['parameter', 'parameters', 'function', 'tool_call', 'invoke', 'arg_key', 'arg_value'])
function collect(props?: Record<string, AgentToolParamProperty>): void {
  for (const [key, def] of Object.entries(props ?? {})) {
    names.add(key)
    collect(def.items?.properties)
  }
}
for (const tool of ULINK_AGENT_TOOLS) collect(tool.function.parameters.properties)

const NAME = `(?:${[...names].join('|')})`
const OPEN = `<${NAME}(?:[\\s=][^<>]*)?>`
const CLOSE = `</${NAME}\\s*>`
const LEADING = new RegExp(`^(?:\\s*${OPEN})+\\s*`, 'i')
/** 下一个参数整段串了进来：`Coolors</title><url>https://…` */
const NEXT_PARAM = new RegExp(`\\s*${CLOSE}\\s*${OPEN}[\\s\\S]*$`, 'i')
const TRAILING = new RegExp(`(?:\\s*${CLOSE})+\\s*$`, 'i')

function stripResidue(text: string): string {
  if (!text.includes('<')) return text
  const body = text.replace(LEADING, '').replace(NEXT_PARAM, '')
  const tail = body.match(TRAILING)
  if (!tail) return body
  const rest = body.slice(0, tail.index)
  // 「怎么写 <title></title>」：前面有配对的开标记，是正文
  const name = tail[0].match(/<\/([\w-]+)/)![1]
  return new RegExp(`<${name}(?:[\\s=][^<>]*)?>`, 'i').test(rest) ? body : rest
}

/** 递归清理工具参数里的所有字符串 */
export function cleanToolArgs<T>(value: T): T {
  if (typeof value === 'string') return stripResidue(value) as T
  if (Array.isArray(value)) return value.map(cleanToolArgs) as T
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, cleanToolArgs(v)])) as T
  }
  return value
}
