import { describe, it, expect } from 'vitest'
import { arrangeTurnSegments, parseTurnContentSegments } from '../../lib/ai/chatStreamParser.js'
import { replyDisplayContent } from '../../lib/ai/mimoReply.js'
import type { AiCandidateBookmark } from '../../types/ai.js'

const FENCE = '```'
const card = (title: string, url: string) =>
  `${FENCE}ulink-card\n${JSON.stringify({ title, url, notes: title + ' 简介' })}\n${FENCE}`
const cand = (title: string, url: string): AiCandidateBookmark => ({ title, url, notes: '' })

describe('卡片嵌进正文：arrangeTurnSegments / 占位 / 展示正文', () => {
  it('回复结束后保留卡片块：卡片仍在模型写它的位置，不跳到末尾', () => {
    const reply = `开头介绍。\n\n${card('Misskey', 'https://misskey.io')}\nMisskey 适合二次元用户。\n\n结尾总结。\n<!-- suggestions: ["再来几个"] -->`
    const content = replyDisplayContent(reply, '去掉卡片的版本')
    expect(content).toContain('ulink-card')
    expect(content).not.toContain('suggestions')
    const { segments } = parseTurnContentSegments(content)
    expect(segments.map((s) => s.type)).toEqual(['text', 'card', 'text'])
  })

  it('reply 为空时回退到 cleanText', () => {
    expect(replyDisplayContent('<!-- suggestions: [] -->', '兜底')).toBe('兜底')
  })

  it('流式中卡片块未闭合：输出占位而不是把半截 JSON 露出来', () => {
    const { segments } = parseTurnContentSegments(`先说一句。\n\n${FENCE}ulink-card\n{"title":"Mis`)
    expect(segments.map((s) => s.type)).toEqual(['text', 'card-pending'])
    // 只打出半截反引号时还不能确定是卡片，不占位
    const half = parseTurnContentSegments('先说一句。\n\n``')
    expect(half.segments.map((s) => s.type)).toEqual(['text'])
  })

  it('同一网站出现两次：第二次转为紧凑链接', () => {
    const content = `${card('Misskey', 'https://misskey.io')}\n介绍。\n\n${card('Misskey', 'https://misskey.io/')}\n再提一次。`
    const { segments } = parseTurnContentSegments(content)
    const cards = arrangeTurnSegments(segments, []).filter((s) => s.type === 'card')
    expect(cards).toHaveLength(2)
    expect(cards[0]).not.toHaveProperty('compact')
    expect(cards[1]).toMatchObject({ compact: true })
  })

  it('正文卡片块里没有的候选：插到第一次提到它的段落之后；找不到才放末尾', () => {
    const { segments } = parseTurnContentSegments('第一段讲总体。\n\n第二段推荐 GitHub 上的项目。\n\n第三段收尾。')
    const out = arrangeTurnSegments(segments, [
      cand('GitHub', 'https://github.com'),
      cand('无关站', 'https://nowhere.example'),
    ])
    expect(out.map((s) => s.type)).toEqual(['text', 'card', 'text', 'card'])
    expect((out[0] as { rawText: string }).rawText).toContain('第二段')
    expect((out[2] as { rawText: string }).rawText).toBe('第三段收尾。')
    expect(out[3]).toMatchObject({ trailing: true })
  })

  it('按主机名也能匹配提及位置（mstdn.jp 这类没有中文名的站）', () => {
    const { segments } = parseTurnContentSegments('可以试试 mstdn.jp，人很多。\n\n其它略。')
    const out = arrangeTurnSegments(segments, [cand('Mastodon 日本站', 'https://mstdn.jp/')])
    expect(out.map((s) => s.type)).toEqual(['text', 'card', 'text'])
  })

  it('正文已嵌入的卡片不会被 candidates 再追加一次', () => {
    const content = `${card('Misskey', 'https://misskey.io')}\n介绍。`
    const { segments, allCandidates } = parseTurnContentSegments(content)
    const out = arrangeTurnSegments(segments, allCandidates)
    expect(out.filter((s) => s.type === 'card')).toHaveLength(1)
  })
})
