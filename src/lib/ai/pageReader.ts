/**
 * pageReader.ts — 网页正文读取（视频链接读取失败时的兜底也走这里）
 *
 * 1. 只请求自家 read-page 云函数，由它直接抓取目标网页，前端零直连外站；
 * 2. 目标 URL 会发送到与链服务器，每次触发以 toast 告知；
 * 3. 有超时与 AbortSignal，读不到就如实返回错误，绝不伪造内容。
 */

import { t } from '../../i18n/index.js'
import { toast } from '../toast.js'
import { getApiToken } from '../authDriver.js'
import { edgeFnUrl } from '../cloudbase.js'
import { isPrivateUrl, sanitizeUrlForExternalService } from './urlGuard.js'

export interface PageReadResult {
  success: boolean
  url: string
  title?: string
  description?: string
  markdown?: string
  error?: string
}

export async function fetchPageContent(
  targetUrl: string,
  options: { signal?: AbortSignal; timeoutMs?: number; maxChars?: number; silentNotice?: boolean } = {}
): Promise<PageReadResult> {
  const cleanUrl = targetUrl.trim()
  if (!cleanUrl || !/^https?:\/\//i.test(cleanUrl)) {
    return {
      success: false,
      url: cleanUrl,
      error: t('ai.pageInvalidUrl'),
    }
  }

  if (isPrivateUrl(cleanUrl)) {
    return {
      success: false,
      url: cleanUrl,
      error: t('ai.pagePrivateHostBlocked'),
    }
  }

  // 服务端转发需登录态：未配置/未登录时如实报错，绝不回退成前端直连第三方
  //（CloudBase 云函数同样校验 Bearer token —— 转发层不开放匿名调用，否则会沦为免费代理）
  let token = ''
  try {
    token = await getApiToken()
  } catch {
    token = ''
  }
  if (!token) {
    return {
      success: false,
      url: cleanUrl,
      error: t('ai.pageUnavailable'),
    }
  }
  const authHeaders: Record<string, string> = { Authorization: `Bearer ${token}` }
  const endpoint = edgeFnUrl('read-page')
  if (!endpoint) {
    return {
      success: false,
      url: cleanUrl,
      error: t('ai.pageUnavailable'),
    }
  }

  const timeoutMs = options.timeoutMs ?? 10000
  const timeoutController = new AbortController()
  const timeoutId = setTimeout(() => timeoutController.abort(), timeoutMs)

  const abort = () => timeoutController.abort()
  options.signal?.addEventListener('abort', abort, { once: true })

  try {
    if (options.signal?.aborted) return { success: false, url: cleanUrl, error: t('ai.pageTimeout') }
    const safeUrl = sanitizeUrlForExternalService(cleanUrl)
    // 用户可见隐私披露：本次请求会把目标 URL 经服务端发送给第三方 r.jina.ai（每次触发均提示，不做静默外送）
    if (!options.silentNotice) {
      toast(t('ai.pageThirdPartyNotice'))
    }
    // 前端只调自家 read-page 云函数（服务端转发 r.jina.ai），零直连第三方
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...authHeaders,
      },
      body: JSON.stringify({ url: safeUrl, maxChars: options.maxChars ?? 8000 }),
      signal: timeoutController.signal,
    })

    if (!res.ok) {
      void res.body?.cancel().catch(() => {})
      return {
        success: false,
        url: cleanUrl,
        error: t('ai.pageReadFailed', { status: res.status, statusText: res.statusText }),
      }
    }

    const data: { text?: unknown } = await res.json()
    const text = typeof data.text === 'string' ? data.text : ''
    if (!text || text.trim().length === 0) {
      return {
        success: false,
        url: cleanUrl,
        error: t('ai.pageEmpty'),
      }
    }

    // 从 Jina Reader 标准返回头中提炼标题与描述
    let title: string | undefined
    let description: string | undefined

    const titleMatch = text.match(/^Title:\s*(.+)$/im) || text.match(/^#\s+(.+)$/m)
    if (titleMatch) title = titleMatch[1].trim()

    const descMatch = text.match(/^Description:\s*(.+)$/im)
    if (descMatch) {
      description = descMatch[1].trim()
    } else {
      const bodyClean = text
        .replace(/^Title:\s*.*$/im, '')
        .replace(/^URL Source:\s*.*$/im, '')
        .replace(/^Markdown Content:\s*.*$/im, '')
        .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
        .replace(/[#*`_~>-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      if (bodyClean.length > 10) {
        description = bodyClean.slice(0, 160)
      }
    }

    return {
      success: true,
      url: cleanUrl,
      title,
      description,
      // 限制上下文长度，防 context 溢出；视频深度提取场景可调大 maxChars 以覆盖字幕/评论区
      markdown: text.slice(0, options.maxChars ?? 8000),
    }
  } catch (err: unknown) {
    if (timeoutController.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return {
        success: false,
        url: cleanUrl,
        error: t('ai.pageTimeout'),
      }
    }
    return {
      success: false,
      url: cleanUrl,
      error: t('ai.pageNetError', { msg: (err instanceof Error && err.message) || 'Unknown error' }),
    }
  } finally {
    clearTimeout(timeoutId)
    options.signal?.removeEventListener('abort', abort)
  }
}
