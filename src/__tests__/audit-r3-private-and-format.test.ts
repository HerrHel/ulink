/** 第三轮审查修复（2026-12-29）：私密会话撤销、脱敏、排版占位符、被拒网址。 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent, h, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'

const undo = vi.hoisted(() => ({ fns: [] as Array<() => void> }))
vi.mock('../lib/toast.js', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  toast: vi.fn(),
  toastWithUndo: (_msg: string, fn: () => void) => { undo.fns.push(fn) },
  showConfirm: vi.fn(async () => true),
}))

import { useAiChatSessions } from '../composables/domain/useAiChatSessions.js'
import { closeVaultSessions, createNewSession, K_AI_SESSIONS, loadSessions, openVaultSessions, saveSessions, updateSession, type AiChatSession } from '../lib/ai/chatSessions.js'
import { candidateToBookmark, saveCandidates } from '../lib/ai/candidateSave.js'
import { formatLightMarkdown } from '../lib/ai/chatStreamParser.js'
import { healDeadlink } from '../lib/ai/siteActions.js'
import { useDataStore } from '../stores/data.js'
import { useUIStore } from '../stores/ui.js'
import { unlockVaultForTest } from './helpers/vaultTestKit.js'

const turn = (content: string) => ({ id: 't-' + content, role: 'user' as const, content, timestamp: 1 })
const disk = () => localStorage.getItem(K_AI_SESSIONS) || ''

function mountSessions() {
  let api!: ReturnType<typeof useAiChatSessions>
  const wrapper = mount(defineComponent({
    setup() {
      api = useAiChatSessions({ aiQuery: ref(''), aiLoading: ref(false), t: ((k: string) => k) as never })
      return () => h('div')
    },
  }))
  return { api, wrapper }
}

async function goTo(space: 'main' | 'vault') {
  useUIStore().curSpace = space
  // 应用里由切换空间的流程统一开关；这里面板可能已卸载，手动对齐
  if (space === 'vault') await openVaultSessions()
  else closeVaultSessions()
  await flushPromises()
}

function addSession(api: ReturnType<typeof useAiChatSessions>, content: string) {
  const s = createNewSession()
  updateSession(s.id, [turn(content)])
  api.sessions.value = loadSessions()
  return s
}

beforeEach(() => {
  closeVaultSessions()
  localStorage.clear()
  setActivePinia(createPinia())
  undo.fns = []
})

describe('删除对话后换空间再点撤销', () => {
  it.each(['面板还开着', '面板已关闭'])('私密对话不会写进主页的本地存储（%s）', async (how) => {
    await unlockVaultForTest()
    const { api, wrapper } = mountSessions()
    await goTo('vault')
    const s = addSession(api, '私密内容')
    expect(s.space).toBe('vault')
    await api.handleDeleteSession(s.id)
    if (how === '面板已关闭') wrapper.unmount()
    await goTo('main')
    undo.fns[undo.fns.length - 1]()
    expect(disk()).not.toContain('私密内容')
    expect(loadSessions().some((x) => x.id === s.id)).toBe(false)
  })

  it('主页对话不会写进私密空间', async () => {
    await unlockVaultForTest()
    const { api, wrapper } = mountSessions()
    const s = addSession(api, '主页内容')
    await api.handleDeleteSession(s.id)
    wrapper.unmount()
    await goTo('vault')
    undo.fns[undo.fns.length - 1]()
    expect(loadSessions().some((x) => x.id === s.id)).toBe(false)
    await goTo('main')
  })

  it('没换空间时撤销照常恢复', async () => {
    const { api } = mountSessions()
    const s = addSession(api, '主页内容')
    await api.handleDeleteSession(s.id)
    expect(disk()).not.toContain('主页内容')
    undo.fns[undo.fns.length - 1]()
    expect(disk()).toContain('主页内容')
    expect(api.currentSessionId.value).toBe(s.id)
  })

  it('写主页会话时剔除混进来的私密会话', () => {
    const base = { title: '', createdAt: 1, updatedAt: 1 }
    saveSessions([
      { ...base, id: 'a', turns: [turn('普通')] },
      { ...base, id: 'b', turns: [turn('私密')], space: 'vault' },
    ] as AiChatSession[], 'main')
    expect(disk()).toContain('普通')
    expect(disk()).not.toContain('私密')
  })
})

it('工具参数里嵌套的密钥也脱敏，其余类型原样保留', () => {
  const key = ['sk-', 'abcdefghij1234567890'].join('')
  const s = createNewSession()
  saveSessions([{
    ...s,
    turns: [{ ...turn('x'), role: 'assistant', toolCalls: [{ id: '1', name: 'f', arguments: { a: key, n: 3, ok: true, list: [{ notes: key }] } }] }],
  }])
  expect(disk()).not.toContain(key)
  const args = loadSessions()[0].turns[0].toolCalls![0].arguments as Record<string, unknown>
  expect(args).toMatchObject({ n: 3, ok: true })
  expect(Array.isArray(args.list)).toBe(true)
})

describe('正文自带占位符写法', () => {
  it.each(['`%%TK_0%%`', '普通 %%TK_0%% 与 `a`', '%%CODEBLOCK_3%%', '`\uE000TK_0\uE001`'])('原样显示、不报错：%s', (raw) => {
    const html = formatLightMarkdown(raw)
    expect(html).toContain(raw.replace(/[`\uE000\uE001]/g, '').split(' ')[0])
    expect(html).not.toContain('undefined')
  })
  it('正常的行内代码、链接和代码块仍能还原', () => {
    const html = formatLightMarkdown('看 [**文档**](https://a.example/x) 和 `b*c`\n\n```js\nlet x = 1\n```')
    expect(html).toContain('<strong>文档</strong></a>')
    expect(html).toContain('<code class="chat-flow-code">b*c</code>')
    expect(html).toContain('let x = 1')
    expect(html).not.toMatch(/[\uE000\uE001]|TK_|CODEBLOCK_/)
  })
})

describe('被拒的网址不落库', () => {
  const bad = 'javascript:alert(1)'
  it('保存候选网站：跳过不合法的，合法的照存', () => {
    const ds = useDataStore()
    const before = ds.bookmarks.length
    expect(candidateToBookmark(ds, { title: 'x', url: bad } as never).url).toBe('')
    const rows = saveCandidates(ds, [{ title: '坏', url: bad }, { title: '好', url: 'good.example' }] as never)
    expect(rows.map((b) => b.url)).toEqual(['https://good.example'])
    expect(ds.bookmarks.length).toBe(before + 1)
    expect(saveCandidates(ds, [{ title: '坏', url: bad }] as never)).toEqual([])
  })
  it('替换失效书签：拒绝并保留原书签', async () => {
    const ds = useDataStore()
    const [b] = saveCandidates(ds, [{ title: '旧', url: 'https://old.example' }] as never)
    const res = await healDeadlink(b.id, { title: '坏', url: bad } as never)
    expect(res.success).toBe(false)
    expect(ds.bookmarkMap[b.id].url).toBe('https://old.example')
  })
})
