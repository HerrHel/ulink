/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { ref, defineComponent, h } from 'vue'
import { mount } from '@vue/test-utils'

const dbRpcMock = vi.hoisted(() => vi.fn())
vi.mock('../../lib/dbApi.js', () => ({
  dbRpc: dbRpcMock,
  dbFrom: vi.fn(),
}))

import {
  createNewSession,
  updateSession,
  deleteSessionById,
  resetSessionToDraft,
  clearAllSessions,
  loadSessions,
  pruneSessionForCloud,
  type AiChatSession,
} from '../../lib/ai/chatSessions.js'
import {
  addManualEntry,
  removeProfileEntry,
  clearProfile,
  loadProfile,
  mergeAiProfiles,
  type AiProfile,
} from '../../lib/ai/aiProfile.js'
import {
  readAiSyncState,
  resetAiSyncState,
  registerAiSyncScheduler,
  onAiSessionsReloaded,
  onAiProfileReloaded,
  emitAiSessionsReloaded,
  AI_SYNC_SCHEDULE_EVENT,
} from '../../lib/ai/aiSyncBus.js'
import { mergeAiSessionsForSync } from '../../lib/ai/aiSyncMerge.js'
import { syncAiData, wipeCloudAiData } from '../../composables/domain/useAiSync.js'
import { useAiChatSessions } from '../../composables/domain/useAiChatSessions.js'
import { useAuthStore } from '../../stores/auth.js'
import { useUIStore } from '../../stores/ui.js'
import { K_DATA_OWNER, getInstanceOwner, __resetDataOwnerForTest } from '../../lib/dataOwner.js'

beforeEach(() => {
  localStorage.clear()
  setActivePinia(createPinia())
  __resetDataOwnerForTest()
  registerAiSyncScheduler(null)
  dbRpcMock.mockReset()
})

describe('pruneSessionForCloud — 轻量化裁剪与隐私过滤', () => {
  it('私密空间会话（space=vault）与空草稿绝不上云', () => {
    const empty: AiChatSession = { id: 's0', title: '', turns: [], createdAt: 1, updatedAt: 1 }
    const vault: AiChatSession = {
      id: 'sv',
      title: '私密',
      space: 'vault',
      turns: [{ id: 't1', role: 'user', content: '私密书签密码', timestamp: 1 }],
      createdAt: 1,
      updatedAt: 1,
    }
    expect(pruneSessionForCloud(empty)).toBeNull()
    expect(pruneSessionForCloud(vault)).toBeNull()
  })

  it('剔除思考链/后台上下文/发送摘要/附件正文与图片，保留可读主干并脱敏', () => {
    const sk = 'sk-abcdefghij1234567890'
    const session: AiChatSession = {
      id: 's1',
      title: `调研 ${sk}`,
      createdAt: 10,
      updatedAt: 20,
      turns: [
        {
          id: 'u1',
          role: 'user',
          content: `帮我查查 ${sk}`,
          promptContent: '巨大后台检索上下文...',
          sendSummary: { totalChars: 1234 } as never,
          attachedCards: [{ type: 'bm', id: 'b1', title: `卡 ${sk}`, url: 'https://example.com' }],
          attachedFiles: [
            {
              id: 'f1',
              name: `secret-${sk}.txt`,
              type: 'file',
              mimeType: 'text/plain',
              size: 100,
              sizeFormatted: '100 B',
              dataUrl: 'data:text/plain;base64,AAAA',
              textContent: '附件全文内容...',
            },
          ],
          timestamp: 11,
        },
        {
          id: 'a1',
          role: 'assistant',
          content: '推荐这个工具',
          reasoning: '冗长的思考过程...',
          reasoningTimeMs: 3200,
          loading: true,
          isThinking: true,
          _traceOpen: true,
          _thinkingOpen: true,
          candidates: [{ title: `工具 ${sk}`, url: 'https://tool.example', notes: 'password: mysecret' }],
          timestamp: 12,
        },
      ],
    }

    const pruned = pruneSessionForCloud(session)!
    expect(pruned).not.toBeNull()
    const raw = JSON.stringify(pruned)
    expect(raw).not.toContain(sk)
    expect(raw).not.toContain('mysecret')
    expect(raw).not.toContain('冗长的思考过程')
    expect(raw).not.toContain('巨大后台检索上下文')
    expect(raw).not.toContain('附件全文内容')
    expect(raw).not.toContain('data:text/plain;base64')
    expect(pruned.turns[0].promptContent).toBeUndefined()
    expect(pruned.turns[0].sendSummary).toBeUndefined()
    expect(pruned.turns[0].attachedFiles?.[0].sizeFormatted).toBe('100 B')
    expect(pruned.turns[0].attachedFiles?.[0].textContent).toBeUndefined()
    expect(pruned.turns[1].reasoning).toBeUndefined()
    expect(pruned.turns[1].reasoningTimeMs).toBe(3200)
    expect(pruned.turns[1].loading).toBeUndefined()
  })
})

describe('mergeAiProfiles — 个人记忆双向合并与删除墓碑', () => {
  it('双端新增不互相覆盖，单条删除和清空水位线正确传播', () => {
    const local: AiProfile = {
      version: 1,
      entries: [
        { id: 'm1', kind: 'explicit', text: '不推荐付费工具', createdAt: 100, updatedAt: 100 },
        { id: 'm2', kind: 'explicit', text: '本地新增偏好', createdAt: 300, updatedAt: 300 },
      ],
      tombstones: [{ id: 'm-del', deletedAt: 250 }],
      updatedAt: 300,
    }
    const remote: AiProfile = {
      version: 1,
      entries: [
        { id: 'm1', kind: 'explicit', text: '不推荐付费工具', createdAt: 100, updatedAt: 100 },
        { id: 'm-del', kind: 'explicit', text: '已被另一端删除的记忆', createdAt: 120, updatedAt: 200 },
        { id: 'm3', kind: 'implicit', text: '我喜欢开源软件', createdAt: 350, updatedAt: 350 },
      ],
      tombstones: [],
      updatedAt: 350,
    }

    const r = mergeAiProfiles(local, remote)
    expect(r.changedLocal).toBe(true)
    expect(r.needsPush).toBe(true)
    expect(r.merged.entries.map((e) => e.id).sort()).toEqual(['m1', 'm2', 'm3'])

    // clearedAt 清除较早记忆，但保留清空之后新建的记忆
    const afterClear = mergeAiProfiles(r.merged, {
      version: 1,
      entries: [{ id: 'm4', kind: 'explicit', text: '清空后新建', createdAt: 500, updatedAt: 500 }],
      clearedAt: 400,
      updatedAt: 500,
    })
    expect(afterClear.merged.entries.map((e) => e.id)).toEqual(['m4'])
  })
})

describe('mergeAiSessionsForSync — 会话合并、冲突与私密空间隔离', () => {
  it('合并远端更新时保留本机同轮思考链，同时严格隔离私密空间与删除墓碑', () => {
    const localSessions: AiChatSession[] = [
      {
        id: 's1',
        title: '会话1',
        createdAt: 100,
        updatedAt: 200,
        turns: [
          { id: 't1', role: 'user', content: 'Q1', promptContent: '本机上下文', timestamp: 150 },
          { id: 't2', role: 'assistant', content: 'A1', reasoning: '本机思考链', timestamp: 200 },
        ],
      },
      {
        id: 's-vault',
        title: '私密对话',
        space: 'vault',
        createdAt: 100,
        updatedAt: 250,
        turns: [{ id: 'tv1', role: 'user', content: '私密', timestamp: 250 }],
      },
      {
        id: 's-remote-del',
        title: '将被远端删除',
        createdAt: 100,
        updatedAt: 200,
        turns: [{ id: 'td1', role: 'user', content: 'old', timestamp: 200 }],
      },
    ]

    const syncState = {
      cursor: 100,
      dirtySessionIds: ['s-vault'],
      deletedSessions: [{ id: 's-local-del', deletedAt: 500 }],
      profileDirty: false,
    }

    const res = mergeAiSessionsForSync({
      localSessions,
      remoteRows: [
        {
          id: 's1',
          title: '会话1-续聊',
          createdAt: 100,
          updatedAt: 300,
          deletedAt: null,
          turns: [
            { id: 't1', role: 'user', content: 'Q1', timestamp: 150 },
            { id: 't2', role: 'assistant', content: 'A1', timestamp: 200 },
            { id: 't3', role: 'user', content: 'Q2', timestamp: 300 },
          ],
        },
        {
          id: 's-remote-del',
          title: '',
          createdAt: 100,
          updatedAt: 400,
          deletedAt: 400,
          turns: [],
        },
        {
          id: 's-local-del',
          title: '本地已删勿复活',
          createdAt: 100,
          updatedAt: 350,
          deletedAt: null,
          turns: [{ id: 'tld1', role: 'user', content: 'x', timestamp: 350 }],
        },
      ],
      syncState,
      maxSessions: 10,
      isInitialPull: false,
    })

    expect(res.localChanged).toBe(true)
    const ids = res.mergedSessions.map((s) => s.id)
    expect(ids).toContain('s1')
    expect(ids).toContain('s-vault')
    expect(ids).not.toContain('s-remote-del')
    expect(ids).not.toContain('s-local-del')

    // 保留本机未上云的 t1.promptContent 与 t2.reasoning
    const s1 = res.mergedSessions.find((s) => s.id === 's1')!
    expect(s1.turns).toHaveLength(3)
    expect(s1.turns[0].promptContent).toBe('本机上下文')
    expect(s1.turns[1].reasoning).toBe('本机思考链')

    // 待推队列只含本地删除墓碑，绝不含私密空间会话
    expect(res.sessionsToPush.map((p) => p.id)).toEqual(['s-local-del'])
  })

  it('远端仅重命名（titleUpdatedAt 更新但 updatedAt 不变）时同步新标题且不重排本机排序', () => {
    const res = mergeAiSessionsForSync({
      localSessions: [
        { id: 's-old', title: '原标题', createdAt: 10, updatedAt: 100, turns: [{ id: 't1', role: 'user', content: 'a', timestamp: 100 }] },
      ],
      remoteRows: [
        { id: 's-old', title: '新标题', titleUpdatedAt: 900, createdAt: 10, updatedAt: 100, deletedAt: null, turns: [{ id: 't1', role: 'user', content: 'a', timestamp: 100 }] },
      ],
      syncState: { cursor: 50, dirtySessionIds: [], deletedSessions: [], profileDirty: false },
      maxSessions: 10,
      isInitialPull: false,
    })
    expect(res.localChanged).toBe(true)
    expect(res.mergedSessions[0].title).toBe('新标题')
    expect(res.mergedSessions[0].updatedAt).toBe(100)
    expect(res.mergedSessions[0].titleUpdatedAt).toBe(900)
  })
})

describe('本地变更脏标记与登出清理', () => {
  it('会话/记忆变更写脏标记并触发调度；localOnly 登出不留云端删除墓碑', () => {
    const sched = vi.fn()
    registerAiSyncScheduler(sched)

    const s = createNewSession()
    updateSession(s.id, [{ id: 't1', role: 'user', content: '你好', timestamp: 10 }])
    addManualEntry('简洁回答')
    expect(readAiSyncState().dirtySessionIds).toContain(s.id)
    expect(readAiSyncState().profileDirty).toBe(true)
    expect(sched).toHaveBeenCalled()

    // 登出仅清本机，不生成删除墓碑
    clearAllSessions({ localOnly: true })
    expect(loadSessions()).toEqual([])
    expect(readAiSyncState().deletedSessions).toEqual([])
    expect(readAiSyncState().cursor).toBe(0)

    // 用户主动删会话则生成墓碑
    const s2 = createNewSession()
    updateSession(s2.id, [{ id: 't2', role: 'user', content: '待删', timestamp: 20 }])
    deleteSessionById(s2.id)
    expect(readAiSyncState().deletedSessions.map((d) => d.id)).toContain(s2.id)

    resetAiSyncState()
    const s3 = createNewSession()
    updateSession(s3.id, [{ id: 't3', role: 'user', content: '撤回回草稿', timestamp: 30 }])
    resetSessionToDraft(s3.id)
    expect(readAiSyncState().deletedSessions.map((d) => d.id)).toContain(s3.id)

    const m = addManualEntry('临时条目')
    if (m.ok) removeProfileEntry(m.entry.id)
    expect(readAiSyncState().profileDirty).toBe(true)
    clearProfile()
    expect(loadProfile().entries).toEqual([])
  })
})

describe('useAiSync — 云端拉推闭环、开关拦截与清空云端', () => {
  function loginAs(uid: string) {
    localStorage.setItem(K_DATA_OWNER, uid)
    const auth = useAuthStore()
    auth.user = { id: uid, email: `${uid}@example.test` } as never
    auth.session = { access_token: 'tok', user: auth.user } as never
    const ui = useUIStore()
    ui.aiEnabled = true
    ui.aiCloudSync = true
    ui.saveUIState()
  }

  it('拉取远端会话与记忆 → 触发视图重载 → 推送本地脏变更并推进游标', async () => {
    loginAs('u-sync-1')
    const sLocal = createNewSession()
    updateSession(sLocal.id, [{ id: 'tu1', role: 'user', content: '本地问题', timestamp: 2000 }])
    addManualEntry('本地偏好')

    const onSess = vi.fn()
    const onProf = vi.fn()
    const stopS = onAiSessionsReloaded(onSess)
    const stopP = onAiProfileReloaded(onProf)

    dbRpcMock.mockImplementation(async (fn: string) => {
      if (fn === 'ai_sync_pull') {
        return {
          data: {
            cursor: 1500,
            maxSessions: 10,
            sessions: [
              {
                id: 's-remote',
                title: '远端会话',
                createdAt: 1000,
                updatedAt: 1500,
                deletedAt: null,
                turns: [{ id: 'tr1', role: 'user', content: '远端提问', timestamp: 1500 }],
              },
            ],
            profile: {
              version: 1,
              entries: [{ id: 'mr1', kind: 'explicit', text: '远端记忆', createdAt: 1000, updatedAt: 1000 }],
              tombstones: [],
              clearedAt: 0,
              updatedAt: 1000,
            },
          },
          error: null,
        }
      }
      if (fn === 'ai_sync_push') {
        return {
          data: { ok: true, cursor: 2500, maxSessions: 10, prunedIds: [], profileConflict: false },
          error: null,
        }
      }
      return { data: null, error: null }
    })

    const ok = await syncAiData(true)
    expect(ok).toBe(true)
    expect(onSess).toHaveBeenCalledTimes(1)
    expect(onProf).toHaveBeenCalledTimes(1)

    expect(loadSessions().map((s) => s.id)).toContain('s-remote')
    expect(loadProfile().entries.map((e) => e.text).sort()).toEqual(['本地偏好', '远端记忆'])

    const pushCall = dbRpcMock.mock.calls.find((c) => c[0] === 'ai_sync_push')!
    expect(pushCall[1].p_sessions.map((s: any) => s.id)).toEqual([sLocal.id])
    expect(pushCall[1].p_profile.entries.map((e: any) => e.text).sort()).toEqual(['本地偏好', '远端记忆'])

    const st = readAiSyncState()
    expect(st.cursor).toBe(2500)
    expect(st.dirtySessionIds).toEqual([])
    expect(st.profileDirty).toBe(false)

    stopS()
    stopP()
  })

  it('关闭 aiCloudSync 或账号归属不匹配时不触网；wipeCloudAiData 可清空云端并保留本机', async () => {
    loginAs('u-sync-2')
    const ui = useUIStore()
    ui.aiCloudSync = false
    ui.saveUIState()
    expect(await syncAiData(true)).toBe(false)
    expect(dbRpcMock).not.toHaveBeenCalled()

    ui.aiCloudSync = true
    ui.saveUIState()
    localStorage.setItem(K_DATA_OWNER, 'another-user')
    __resetDataOwnerForTest()
    expect(await syncAiData(true)).toBe(false)
    expect(dbRpcMock).not.toHaveBeenCalled()

    // 恢复归属（模拟重载后归属回到当前账号）并清空云端
    localStorage.setItem(K_DATA_OWNER, 'u-sync-2')
    __resetDataOwnerForTest()
    getInstanceOwner()
    const s = createNewSession()
    updateSession(s.id, [{ id: 't1', role: 'user', content: '保留本地', timestamp: 10 }])
    dbRpcMock.mockResolvedValue({ data: { ok: true }, error: null })
    expect(await wipeCloudAiData('all')).toBe(true)
    expect(dbRpcMock).toHaveBeenCalledWith('ai_sync_wipe', { p_scope: 'all' })
    expect(loadSessions()).toHaveLength(1)
  })

  it.each(['ai_sync_pull', 'ai_sync_push'])('%s 还没返回时又有新改动：不会因为这一轮收尾而漏传', async (during) => {
    ;(useAuthStore() as unknown as { user: unknown }).user = { id: 'u-sync-1' }
    localStorage.setItem(K_DATA_OWNER, 'u-sync-1')
    __resetDataOwnerForTest()
    getInstanceOwner()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const turn = (id: string) => ({ id, role: 'user' as const, content: id, timestamp: 1 })
      const talk = createNewSession(); updateSession(talk.id, [turn('t1')])
      const gone = createNewSession(); updateSession(gone.id, [turn('g1')])
      const calls: Array<{ fn: string; args: { p_sessions?: Array<{ id: string; turns: unknown[]; deletedAt?: number }>; p_profile?: unknown } }> = []
      let once = true
      dbRpcMock.mockImplementation(async (fn: string, args: never) => {
        calls.push({ fn, args })
        if (fn === during && once) {
          once = false
          vi.setSystemTime(Date.now() + 1000)
          updateSession(talk.id, [turn('t1'), turn('t2')])
          deleteSessionById(gone.id)
          addManualEntry('回答要简短')
        }
        return { data: fn === 'ai_sync_pull' ? { cursor: 1, sessions: [], profile: null } : { ok: true, cursor: 2 }, error: null }
      })
      expect(await syncAiData()).toBe(true)
      vi.setSystemTime(Date.now() + 60_000)
      expect(await syncAiData()).toBe(true)
      const sent = calls.filter(c => c.fn === 'ai_sync_push').flatMap(c => c.args.p_sessions ?? [])
      expect(sent.filter(s => s.id === talk.id).slice(-1)[0].turns).toHaveLength(2)
      expect(sent.some(s => s.id === gone.id && s.deletedAt)).toBe(true)
      expect(calls.some(c => c.fn === 'ai_sync_push' && c.args.p_profile)).toBe(true)
      expect(readAiSyncState()).toMatchObject({ dirtySessionIds: [], deletedSessions: [], profileDirty: false })
    } finally { vi.useRealTimers() }
  })

  it('未注册同步回调时通过 CustomEvent 通知生命周期懒加载调度，且 useAiChatSessions 响应远端刷新', () => {
    const onEvt = vi.fn()
    window.addEventListener(AI_SYNC_SCHEDULE_EVENT, onEvt)
    const s = createNewSession('首会话')
    updateSession(s.id, [{ id: 't1', role: 'user', content: 'Q1', timestamp: 10 }])
    expect(onEvt).toHaveBeenCalledTimes(1)
    window.removeEventListener(AI_SYNC_SCHEDULE_EVENT, onEvt)

    let chatApi!: ReturnType<typeof useAiChatSessions>
    const Host = defineComponent({
      setup() {
        chatApi = useAiChatSessions({
          aiQuery: ref(''),
          aiLoading: ref(false),
          t: ((k: string) => k) as never,
        })
        return () => h('div')
      },
    })
    const wrapper = mount(Host)
    expect(chatApi.chatTurns.value).toHaveLength(1)

    // 模拟云同步拉到另一端新增的一轮回复并落盘后发出重载信号
    updateSession(s.id, [
      { id: 't1', role: 'user', content: 'Q1', timestamp: 10 },
      { id: 't2', role: 'assistant', content: 'A1-from-remote', timestamp: 20 },
    ])
    emitAiSessionsReloaded()
    expect(chatApi.chatTurns.value).toHaveLength(2)
    expect(chatApi.chatTurns.value[1].content).toBe('A1-from-remote')

    // 若当前会话被远端删除，非空对话切回剩余会话或新建空草稿
    deleteSessionById(s.id)
    emitAiSessionsReloaded()
    expect(chatApi.chatTurns.value).toEqual([])
    wrapper.unmount()
  })
})
