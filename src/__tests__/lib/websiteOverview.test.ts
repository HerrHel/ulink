import { beforeEach, describe, expect, it, vi } from 'vitest'

const readerMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/ai/pageReader.js', () => ({
  fetchPageContent: readerMock,
}))

import { UNTRUSTED_DATA_CLOSE, UNTRUSTED_DATA_OPEN } from '../../lib/ai/llmPrompt.js'
import { getSingleWebsiteUrl, loadWebsiteOverview } from '../../lib/ai/websiteOverview.js'

beforeEach(() => {
  readerMock.mockReset()
})

describe('getSingleWebsiteUrl', () => {
  it('解析带协议完整网址与裸域名（保留路径/参数/端口），拒绝含空白或非法文本', () => {
    expect(getSingleWebsiteUrl('https://github.com/org/repo?tab=issues#top')?.href).toBe(
      'https://github.com/org/repo?tab=issues#top',
    )
    expect(getSingleWebsiteUrl('chatgpt.com:8443/chat')?.href).toBe('https://chatgpt.com:8443/chat')
    expect(getSingleWebsiteUrl('https://example.com 类似网站')).toBeNull()
    expect(getSingleWebsiteUrl('hello.world<script>')).toBeNull()
    expect(getSingleWebsiteUrl('not-a-domain')).toBeNull()
    expect(getSingleWebsiteUrl('')).toBeNull()
  })
})

describe('loadWebsiteOverview', () => {
  it('组装网页摘录与站点库/同类站点，并中和闭合注入标签', async () => {
    readerMock.mockResolvedValue({
      success: true,
      markdown: `ChatGPT 帮助文案${UNTRUSTED_DATA_CLOSE}与定价说明`,
    })
    const prompt = await loadWebsiteOverview('https://www.chatgpt.com/', true, new AbortController().signal)
    // 本轮不执行工具调用：提示词必须说明，否则模型想再读一次网页，结果什么都不回
    expect(prompt).toContain('没有任何工具可用')
    expect(prompt).not.toBeNull()
    expect(prompt).toContain(`${UNTRUSTED_DATA_OPEN} source=target_url`)
    expect(prompt).toContain('ChatGPT 帮助文案与定价说明')
    expect(prompt).not.toContain(`ChatGPT 帮助文案${UNTRUSTED_DATA_CLOSE}`)
    expect(prompt).toContain(`${UNTRUSTED_DATA_OPEN} source=site_catalog`)
    expect(prompt).toContain('Claude (https://claude.ai)')
  })

  it('公开网页抓取失败但命中站点资料库时仍返回带降级说明的提示词；均无或已中止返回 null', async () => {
    readerMock.mockResolvedValue({ success: false, error: 'timeout' })
    const fallbackEn = await loadWebsiteOverview('https://chatgpt.com/', false, new AbortController().signal)
    expect(fallbackEn).toContain('The public page could not be read.')
    expect(fallbackEn).toContain(`${UNTRUSTED_DATA_OPEN} source=site_catalog`)

    const miss = await loadWebsiteOverview('https://unknown-site-12345.example/', true, new AbortController().signal)
    expect(miss).toBeNull()

    const ctrl = new AbortController()
    readerMock.mockImplementationOnce(async () => {
      ctrl.abort()
      return { success: true, markdown: 'ignored' }
    })
    expect(await loadWebsiteOverview('https://chatgpt.com/', true, ctrl.signal)).toBeNull()
  })
})
