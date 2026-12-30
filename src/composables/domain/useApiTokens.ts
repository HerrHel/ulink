/**
 * useApiTokens.ts — 开放接口（API / MCP）个人访问令牌的自助管理
 *
 * 服务端 RPC（20261209000004，写权限 20261230000001）：create_my_api_token / list_my_api_tokens / revoke_my_api_token，
 * 全部以 auth.uid() 自证身份。明文令牌只在创建成功的那一次返回，本模块**不落盘、不缓存**它：
 * 只放在调用方的一次性展示状态里，关闭即丢。
 */
import { ref } from 'vue'
import { dbRpc } from '../../lib/dbApi.js'
import { getCbFnBase } from '../../lib/cloudbase.js'

export interface ApiTokenRow {
  id: string
  prefix: string
  label: string
  scopes: string[]
  created_at: string
  expires_at: string
  last_used_at: string | null
}

export type CreateTokenResult =
  | { ok: true; token: string; id: string; prefix: string; expires_at: string }
  | { ok: false; reason: 'not_entitled' | 'too_many_tokens' | 'bad_days' | 'login_required' | 'banned' | 'error'; max?: number }

export const API_TOKEN_DAYS = [30, 90, 365] as const

/** kb-api 访问基址：MCP 端点 = `${base}/mcp`，REST = `${base}/v1/...`；未配置云函数基址时为空 */
export function kbApiBase(): string {
  const fn = getCbFnBase()
  return fn ? `${fn}/kb-api` : ''
}

export type ApiClient = 'claude-code' | 'claude-app' | 'json'

/** 给用户直接粘贴的接入内容；claude-app 在界面里填写，只需要令牌本身 */
export function clientConfig(client: ApiClient, base: string, token: string): string {
  const url = `${base}/mcp`
  if (client === 'claude-app') return token
  if (client === 'claude-code') {
    return `claude mcp add --transport http ulink ${url} --header "Authorization: Bearer ${token}"`
  }
  return JSON.stringify({ mcpServers: { ulink: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2)
}

export type ProbeResult = { ok: true; categories: number } | { ok: false; reason: 'invalid_token' | 'not_entitled' | 'quota' | 'network' }

/** kb-api 不开跨域，只有页面与接口同源（线上 ulink.ren）时才能在页面里测试 */
export function canProbe(base: string): boolean {
  try { return !!base && new URL(base).origin === window.location.origin } catch { return false }
}

/** 用令牌真实读一次分类列表，走完「令牌 → 权益 → 计次 → 数据」全程（计 1 次调用） */
export async function probeToken(base: string, token: string): Promise<ProbeResult> {
  try {
    const r = await fetch(`${base}/v1/categories`, {
      headers: { Authorization: `Bearer ${token}` }, credentials: 'omit', signal: AbortSignal.timeout(15_000),
    })
    if (r.ok) {
      const body = await r.json() as { categories?: unknown[] }
      return Array.isArray(body.categories) ? { ok: true, categories: body.categories.length } : { ok: false, reason: 'network' }
    }
    return { ok: false, reason: r.status === 401 ? 'invalid_token' : r.status === 403 ? 'not_entitled' : r.status === 429 ? 'quota' : 'network' }
  } catch {
    return { ok: false, reason: 'network' }
  }
}

export function useApiTokens() {
  const tokens = ref<ApiTokenRow[]>([])
  const loading = ref(false)
  const loadError = ref(false)

  async function refresh(): Promise<void> {
    loading.value = true
    loadError.value = false
    try {
      const { data, error } = await dbRpc<ApiTokenRow[]>('list_my_api_tokens')
      if (error) throw error
      tokens.value = Array.isArray(data) ? data : []
    } catch {
      loadError.value = true
    } finally {
      loading.value = false
    }
  }

  async function create(label: string, days: (typeof API_TOKEN_DAYS)[number], write = false): Promise<CreateTokenResult> {
    try {
      const { data, error } = await dbRpc<CreateTokenResult>('create_my_api_token', { p_label: label.trim().slice(0, 40), p_days: days, ...(write ? { p_write: true } : {}) })
      if (error || !data) return { ok: false, reason: 'error' }
      if (data.ok) await refresh()
      return data
    } catch {
      return { ok: false, reason: 'error' }
    }
  }

  async function revoke(id: string): Promise<boolean> {
    try {
      const { data, error } = await dbRpc<boolean>('revoke_my_api_token', { p_id: id })
      if (error) return false
      await refresh()
      return data === true
    } catch {
      return false
    }
  }

  return { tokens, loading, loadError, refresh, create, revoke }
}
