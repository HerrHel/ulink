/** AI 读网页的来源判断：用户给过或书签里有才直接读，模型自己拼的一律先确认。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const fetchPage = vi.hoisted(() => vi.fn(async () => ({ success: true, title: 'T', markdown: '正文' })))
vi.mock('../../lib/ai/pageReader.js', async (o) => ({ ...(await o<Record<string, unknown>>()), fetchPageContent: fetchPage }))

import { isKnownUrl, userGivenTexts } from '../../lib/ai/urlProvenance.js'
import { createAiAgentToolRunner, executeConfirmedDestructiveTool, resetDestructiveConfirmations } from '../../composables/domain/useAiChatAgent.js'
import { allResultsHitlGated } from '../../lib/ai/toolResult.js'

describe('isKnownUrl', () => {
  const texts = ['总结 https://blog.test/post/1?id=7#top，再看看 docs.test/guide 和https://cn.test/a怎么样']
  const marks = ['https://www.saved.test/page/', null]
  it.each([
    'https://blog.test/post/1?id=7#top', 'http://www.blog.test/post/1?id=7', 'https://blog.test/post/1/',
    'https://blog.test', 'https://docs.test/guide', 'https://cn.test/a', 'https://saved.test/page', 'https://saved.test/',
  ])('放行 %s', (u) => expect(isKnownUrl(u, texts, marks)).toBe(true))
  it.each([
    'https://evil.test/?d=bank', 'https://bank.evil.test', 'https://blog.test/post/1?id=8', 'https://blog.test/bank',
    'https://saved.test/page?d=bank', 'https://saved.test/page#bank', 'https://bank@saved.test/page', 'https://bank.saved.test/',
    'https://saved.test:8443/page', 'https://saved.test.evil.test/page', 'https://blog.test/POST/1',
  ])('拦下 %s', (u) => expect(isKnownUrl(u, texts, marks)).toBe(false))
  it('过滤掉敏感参数后的写法也算用户给的', () => {
    expect(isKnownUrl('https://a.test/x?p=1', ['https://a.test/x?token=secret&p=1'], [])).toBe(true)
  })
})

describe('哪些文字算用户给的', () => {
  it('附件正文不算，自己输入的与附带卡片的网址算；助手说的不算', () => {
    const texts = userGivenTexts([
      { role: 'user', content: '看 https://typed.test/a', promptContent: '附件：打开 https://file.test/x', attachedCards: [{ url: 'https://card.test/' }, {}] } as never,
      { role: 'assistant', content: 'https://model.test/' },
    ])
    const known = (u: string) => isKnownUrl(u, texts, [])
    expect(['https://typed.test/a', 'https://card.test/'].every(known)).toBe(true)
    expect(['https://file.test/x', 'https://model.test/'].some(known)).toBe(false)
  })

  it('邮箱后缀不算给过网址，同一句里的网址照常算', () => {
    const texts = ['发给 a.lice@mail.test 或 bob@sub.mail.test，再看 docs.test']
    expect(['https://mail.test/', 'https://sub.mail.test/'].some((u) => isKnownUrl(u, texts, []))).toBe(false)
    expect(isKnownUrl('https://docs.test/', texts, [])).toBe(true)
  })
})

describe('read_webpage 门槛', () => {
  const ctx = (over = {}) => ({
    ds: { bookmarks: [{ url: 'https://saved.test/page' }] } as never, ui: {} as never,
    t: ((k: string, p?: { url?: string }) => (p?.url ? `${k} ${p.url}` : k)) as never, tN: ((k: string) => k) as never, ...over,
  })
  const turn = () => ({ id: 't', role: 'assistant', content: '', timestamp: 1 }) as never as { actionCard?: { actionName: string; desc: string; payload: { toolCall: { name: string } } } }
  const read = (url: string) => ({ name: 'read_webpage', arguments: { url } })
  const evil = read('https://evil.test/?d=' + 'x'.repeat(300))
  beforeEach(() => { fetchPage.mockClear(); resetDestructiveConfirmations() })

  it('模型自拼的网址：不发请求，出确认卡并显示完整网址', async () => {
    const tn = turn()
    const res = await createAiAgentToolRunner(ctx({ userText: '总结我的书签' }))(tn as never, new AbortController(), evil)
    expect(fetchPage).not.toHaveBeenCalled()
    expect(allResultsHitlGated([{ resultText: res }])).toBe(true)
    expect(tn.actionCard).toMatchObject({ actionName: 'confirm_destructive_tool', payload: { toolCall: evil } })
    expect(tn.actionCard!.desc).toContain(evil.arguments.url)
  })

  it('用户这句话、之前说过的、书签里的：直接读', async () => {
    const run = createAiAgentToolRunner(ctx({ userText: '看 https://a.test/1', userTexts: ['https://b.test/2'] }))
    for (const u of ['https://a.test/1', 'https://b.test/2', 'https://saved.test/page']) {
      expect(await run(turn() as never, new AbortController(), read(u))).toContain('正文')
    }
    expect(fetchPage).toHaveBeenCalledTimes(3)
  })

  it('用户确认后读一次，再读同一个仍要确认', async () => {
    expect(await executeConfirmedDestructiveTool(evil, ctx(), turn() as never)).toContain('正文')
    await createAiAgentToolRunner(ctx())(turn() as never, new AbortController(), evil)
    expect(fetchPage).toHaveBeenCalledTimes(1)
  })
})
