import {
  dispatchSiteCommand,
  mergeDuplicateBookmarks,
  applyInboxZeroClustering,
  createTopicWorkspace,
  healDeadlink,
  clearUndoStack,
} from '../lib/ai/siteCommander.js'
import { setLocale } from '../i18n/index.js'
import type { Bookmark, Category, SiblingGroup } from '../types.js'

// Mock 外部导出模块与 utils
vi.mock('../composables/domain/useDataIO.js', () => ({
  exportData: vi.fn(),
}))

vi.mock('../lib/toast.js', () => ({
  showConfirm: vi.fn(() => Promise.resolve(true)),
  toast: vi.fn(),
  toastWithUndo: vi.fn(),
}))

// 大模型兜底归类：默认无结果（不出网），个别用例按需覆写
const llmClassifyMock = vi.hoisted(() => vi.fn())
vi.mock('../lib/ai/inboxLlmClassify.js', () => ({
  classifyWithLlm: llmClassifyMock,
}))

vi.mock('../utils.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../utils.js')>()
  return {
    ...actual,
    addNewCategory: vi.fn((name: string, app: any) => {
      const cat = { id: 'cat_' + name, name, icon: 'folder', color: '#122E8A', order: 1 }
      app.categories?.push(cat)
      return cat
    }),
  }
})

describe('siteCommander — 站内指令调度器 (In-App Agent CLI)', () => {
  let mockDs: any
  let mockUi: any
  let mockApp: any

  beforeEach(() => {
    vi.clearAllMocks()
    clearUndoStack()
    llmClassifyMock.mockResolvedValue({ assignments: new Map(), sentCount: 0 })

    mockDs = {
      bookmarks: [
        { id: 'b1', title: 'Vue', url: 'https://vuejs.org', categoryId: 'c1' },
        { id: 'b2', title: 'React', url: 'https://react.dev', categoryId: 'uncategorized' },
        { id: 'b3', title: 'Vite', url: 'https://vitejs.dev' }, // 无 categoryId 即未分类
      ] as Bookmark[],
      categories: [
        { id: 'c1', name: '前端开发', icon: 'code', color: '#3b82f6', order: 0 },
        { id: 'c2', name: '设计资源', icon: 'palette', color: '#10b981', order: 1 },
      ] as Category[],
      siblingGroups: [
        { id: 'g1', name: '学习组', bookmarkIds: ['b1'] },
      ] as SiblingGroup[],
      bookmarkMap: {
        b1: { id: 'b1', title: 'Vue', url: 'https://vuejs.org', categoryId: 'c1' },
        b2: { id: 'b2', title: 'React', url: 'https://react.dev', categoryId: 'uncategorized' },
        b3: { id: 'b3', title: 'Vite', url: 'https://vitejs.dev' },
      },
      groupMap: {
        g1: { id: 'g1', name: '学习组', bookmarkIds: ['b1'] },
      },
      customAttributes: [],
      nextBookmarkOrder: vi.fn(() => 10),
      addBookmark: vi.fn((bm: any) => {
        mockDs.bookmarks.push(bm)
        mockDs.bookmarkMap[bm.id] = bm
      }),
      deleteBookmark: vi.fn((id: string) => {
        const idx = mockDs.bookmarks.findIndex((b: any) => b.id === id)
        if (idx >= 0) mockDs.bookmarks.splice(idx, 1)
        delete mockDs.bookmarkMap[id]
      }),
      addGroup: vi.fn((g: any) => {
        mockDs.siblingGroups.push(g)
        mockDs.groupMap[g.id] = g
      }),
      deleteGroup: vi.fn((id: string) => {
        const idx = mockDs.siblingGroups.findIndex((g: any) => g.id === id)
        if (idx >= 0) mockDs.siblingGroups.splice(idx, 1)
        delete mockDs.groupMap[id]
      }),
      deleteCategory: vi.fn((id: string) => {
        const idx = mockDs.categories.findIndex((c: any) => c.id === id)
        if (idx >= 0) mockDs.categories.splice(idx, 1)
      }),
      updateBookmark: vi.fn((id: string, changes: any) => {
        const bm = mockDs.bookmarkMap[id]
        if (bm) Object.assign(bm, changes)
      }),
      updateGroup: vi.fn(),
      _trackChange: vi.fn(),
      emptyTrash: vi.fn(),
    }

    mockUi = {
      curCat: 'all',
      focusedGroupId: null,
      layoutMode: 'grid',
      themeMode: 'manual',
      themeColor: 'light',
      panels: {
        trash: false,
        settings: false,
      },
      overlays: {
        deadLinks: false,
      },
      setThemeColor: vi.fn((color: 'light' | 'dark') => {
        mockUi.themeColor = color
      }),
      toggleTheme: vi.fn(() => {
        mockUi.themeColor = mockUi.themeColor === 'dark' ? 'light' : 'dark'
      }),
      toggleAutoTheme: vi.fn(() => {
        mockUi.themeMode = 'auto'
      }),
      saveUIState: vi.fn(),
    }

    mockApp = {
      categories: mockDs.categories,
      save: vi.fn(),
    }
  })

  // ── 1. 帮助 ──
  it('支持 /help 与帮助指令', async () => {
    const res1 = await dispatchSiteCommand('/help', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(res1.handled).toBe(true)
    expect(res1.action).toBe('help')
    expect(res1.reply).toContain('与链站内指令')

    const res2 = await dispatchSiteCommand('帮助', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(res2.handled).toBe(true)
    expect(res2.reply).toContain('与链站内指令')
  })

  // ── 2. 主题 ──
  it('支持 /theme 切换深色、浅色与自动主题', async () => {
    const resDark = await dispatchSiteCommand('/theme dark', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resDark.handled).toBe(true)
    expect(mockUi.setThemeColor).toHaveBeenCalledWith('dark')
    expect(resDark.reply).toContain('深色模式')

    const resLight = await dispatchSiteCommand('切换浅色模式', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resLight.handled).toBe(true)
    expect(mockUi.setThemeColor).toHaveBeenCalledWith('light')
    expect(resLight.reply).toContain('浅色模式')

    const resAuto = await dispatchSiteCommand('跟随系统主题', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resAuto.handled).toBe(true)
    expect(mockUi.toggleAutoTheme).toHaveBeenCalled()
    expect(resAuto.reply).toContain('跟随系统')

    const resToggle = await dispatchSiteCommand('/theme', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resToggle.handled).toBe(true)
    expect(mockUi.toggleTheme).toHaveBeenCalled()
  })

  // ── 3. 视图 ──
  it('支持 /view 切换列表、宫格与紧凑视图', async () => {
    const resList = await dispatchSiteCommand('/view list', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resList.handled).toBe(true)
    expect(mockUi.layoutMode).toBe('list')
    expect(mockUi.saveUIState).toHaveBeenCalled()

    const resCompact = await dispatchSiteCommand('切换小宫格', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resCompact.handled).toBe(true)
    expect(mockUi.layoutMode).toBe('mini-grid')

    const resGrid = await dispatchSiteCommand('网格视图', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resGrid.handled).toBe(true)
    expect(mockUi.layoutMode).toBe('grid')
  })

  // ── 4. 分类 ──
  it('支持 /cat list 与新建分类', async () => {
    const resList = await dispatchSiteCommand('/cat list', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resList.handled).toBe(true)
    expect(resList.reply).toContain('前端开发')
    expect(resList.reply).toContain('未分类')

    // 新建分类
    const resAdd = await dispatchSiteCommand('/cat add 工具库', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resAdd.handled).toBe(true)
    expect(resAdd.success).toBe(true)
    expect(resAdd.reply).toContain('分类「工具库」创建成功')

    // 重名新建（自然语言说法已交大模型，此处走显式指令）
    const resDup = await dispatchSiteCommand('/cat 前端开发', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resDup.handled).toBe(true)
    expect(resDup.reply).toContain('已存在')
  })

  // ── 5. 回收站 ──
  it('支持 /trash 打开与清空回收站', async () => {
    const resOpen = await dispatchSiteCommand('/trash', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resOpen.handled).toBe(true)
    expect(mockUi.panels.trash).toBe(true)

    // 回收站为空时
    const resClearEmpty = await dispatchSiteCommand('/trash clear', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resClearEmpty.handled).toBe(true)
    expect(resClearEmpty.reply).toContain('回收站当前为空')

    // 回收站有软删除数据时：用户点击确认
    mockDs.bookmarks.push({ id: 'b_del', title: 'Deleted', url: 'https://x.com', deletedAt: Date.now() })
    const resClearFull = await dispatchSiteCommand('清空回收站', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resClearFull.handled).toBe(true)
    expect(mockDs.emptyTrash).toHaveBeenCalled()
    expect(mockApp.save).toHaveBeenCalled()
    expect(resClearFull.reply).toContain('已彻底清空回收站')

    // 用户点击取消：危险操作被拦截，不执行 emptyTrash
    const { showConfirm } = await import('../lib/toast.js')
    vi.mocked(showConfirm).mockResolvedValueOnce(false)
    mockDs.emptyTrash.mockClear()
    const resCancel = await dispatchSiteCommand('/trash clear', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resCancel.handled).toBe(true)
    expect(resCancel.success).toBe(false)
    expect(mockDs.emptyTrash).not.toHaveBeenCalled()
    expect(resCancel.reply).toContain('已取消清空回收站')
  })

  // ── 6. 查重 ──
  it('支持 /dedup 查重巡检', async () => {
    const resDedupClean = await dispatchSiteCommand('/dedup', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resDedupClean.handled).toBe(true)
    expect(resDedupClean.reply).toContain('未发现重复链接')

    // 制造重复链接
    mockDs.bookmarks.push({ id: 'b_dup', title: 'Vue Copy', url: 'https://vuejs.org/' })
    const resDedupFound = await dispatchSiteCommand('查找重复书签', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resDedupFound.handled).toBe(true)
    expect(resDedupFound.reply).toContain('查重检测：发现 1 组重复链接')
    // 卡片是可逐条勾选的预览，不是直接合并
    expect(resDedupFound.actionCard).toMatchObject({ type: 'draft_diff', actionName: 'apply_dedup_diff' })
  })

  // ── 7. 死链与导出 ──
  it('支持 /deadlink 与 /export', async () => {
    const resDead = await dispatchSiteCommand('检查死链', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resDead.handled).toBe(true)
    expect(mockUi.overlays.deadLinks).toBe(true)

    const { exportData } = await import('../composables/domain/useDataIO.js')
    const resExport = await dispatchSiteCommand('/export', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resExport.handled).toBe(true)
    expect(exportData).toHaveBeenCalled()
  })

  // ── 7.x 导出 HITL：模型自主触发也必须经用户二次确认 ──
  it('/export 经 HITL 二次确认：拒绝时不触发导出并如实反馈取消', async () => {
    const { showConfirm } = await import('../lib/toast.js')
    vi.mocked(showConfirm).mockClear()
    vi.mocked(showConfirm).mockResolvedValueOnce(false)
    const { exportData } = await import('../composables/domain/useDataIO.js')
    vi.mocked(exportData).mockClear()

    const res = await dispatchSiteCommand('/export', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(showConfirm).toHaveBeenCalledTimes(1)
    expect(res.handled).toBe(true)
    expect(exportData).not.toHaveBeenCalled()
    expect(res.reply).toContain('已取消')
  })

  // ── 8. 统计报表 ──
  it('支持 /stats 全库统计', async () => {
    const resStats = await dispatchSiteCommand('/stats', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resStats.handled).toBe(true)
    expect(resStats.reply).toContain('书签库运行状态报表')
    expect(resStats.reply).toContain('活跃顶层书签')
  })

  // ── 9. 批量移动未分类 ──
  it('支持 /move uncategorized 移动未分类书签', async () => {
    // 目标分类不存在
    const resNotFound = await dispatchSiteCommand('/move uncategorized 不存在的分类', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resNotFound.handled).toBe(true)
    expect(resNotFound.reply).toContain('未找到分类')

    // 成功移入（自然语言「把所有未分类移到 X」已交大模型，此处走显式指令）
    const resMove = await dispatchSiteCommand('/move uncategorized 前端开发', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resMove.handled).toBe(true)
    expect(mockDs.updateBookmark).toHaveBeenCalledWith('b2', { categoryId: 'c1' })
    expect(mockDs.updateBookmark).toHaveBeenCalledWith('b3', { categoryId: 'c1' })
    expect(mockApp.save).toHaveBeenCalled()
    // 未分类笔记组（g1 无 categoryId）一并移动，侧栏不再残留
    expect(mockDs.updateGroup).toHaveBeenCalledWith('g1', { categoryId: 'c1' })
    expect(resMove.reply).toContain('已成功将 3 项未分类移入「前端开发」分类')
  })

  it('/health 只有未分类笔记时不报「已清零」，并给出整理卡片', async () => {
    const ds = {
      ...mockDs,
      bookmarks: [{ id: 'b1', title: 'Vue', url: 'https://vuejs.org', categoryId: 'c1' }],
      siblingGroups: [
        { id: 'g1', name: '笔记一', categoryId: 'uncategorized', bookmarkIds: ['b1'] },
        { id: 'g2', name: '笔记二', bookmarkIds: [] },
      ],
    }
    const res = await dispatchSiteCommand('/health', { ds: ds as any, ui: mockUi, app: mockApp })
    expect(res.reply).toContain('待整理未分类：2 个')
    expect(res.reply).not.toContain('已清零')
    expect(res.actionCard?.actionName).toBe('inbox_zero')
  })

  it('applyInboxZeroClustering 一项都归不了时如实返回剩余数，不弹确认', async () => {
    const { showConfirm } = await import('../lib/toast.js')
    const ds = {
      ...mockDs,
      categories: [{ id: 'c1', name: '前端开发' }],
      bookmarks: [{ id: 'u1', title: 'Zqxv', url: 'https://zqxv-unknown.example/', categoryId: 'uncategorized' }],
      siblingGroups: [],
    }
    const res = await applyInboxZeroClustering({ ds: ds as any, ui: mockUi, app: mockApp })
    expect(res.movedCount).toBe(0)
    expect(res.remaining).toBe(1)
    expect(res.message).not.toContain('为零')
    expect(showConfirm).not.toHaveBeenCalled()
  })

  it('applyInboxZeroClustering 采纳大模型建议并归类笔记组，撤销可还原', async () => {
    llmClassifyMock.mockResolvedValue({ assignments: new Map([['g:g9', 'c1']]), sentCount: 1 })
    const group = { id: 'g9', name: 'Qrst', categoryId: 'uncategorized', bookmarkIds: [] as string[] }
    const ds = {
      ...mockDs,
      categories: [{ id: 'c1', name: '前端开发' }],
      bookmarks: [],
      siblingGroups: [group],
      updateGroup: vi.fn((_id: string, ch: any) => Object.assign(group, ch)),
    }
    const res = await applyInboxZeroClustering({ ds: ds as any, ui: mockUi, app: mockApp })
    expect(res.movedCount).toBe(1)
    expect(res.remaining).toBe(0)
    expect(group.categoryId).toBe('c1')
    const undo = await dispatchSiteCommand('/undo', { ds: ds as any, ui: mockUi, app: mockApp })
    expect(undo.handled).toBe(true)
    expect(group.categoryId).toBe('uncategorized')
  })

  // ── 10. 孤儿清理与自检 ──
  it('支持 /clean 数据自检与孤立引用清理', async () => {
    // 构造失效 group bookmarkIds
    mockDs.siblingGroups[0].bookmarkIds = ['b1', 'b_ghost']
    const resClean = await dispatchSiteCommand('/clean', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resClean.handled).toBe(true)
    expect(mockDs.updateGroup).toHaveBeenCalledWith('g1', { bookmarkIds: ['b1'] })
    expect(mockApp.save).toHaveBeenCalled()
    expect(resClean.reply).toContain('数据自检修复完成')
  })

  // ── 11. 打开设置 ──
  it('支持 /settings 打开设置面板', async () => {
    const resSettings = await dispatchSiteCommand('打开设置', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resSettings.handled).toBe(true)
    expect(mockUi.panels.settings).toBe(true)
  })

  // ── 12. 非站内命令无缝穿透回退 ──
  it('非站内命令时返回 handled: false', async () => {
    const queries = [
      '推荐几个好用的思维导图工具',
      'https://github.com/vuejs/core',
      'https://www.bilibili.com/video/BV1xx411c7mD',
      '找一些设计灵感网站',
    ]
    for (const q of queries) {
      const res = await dispatchSiteCommand(q, { ds: mockDs, ui: mockUi, app: mockApp })
      expect(res.handled).toBe(false)
    }
  })

  // ── 13. 对话式撤销 (/undo, 撤销刚才的操作) ──
  it('支持 /undo 与对话式撤销回退', async () => {
    // 先执行一次可撤销的批量归类
    await dispatchSiteCommand('/move uncategorized 前端开发', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })

    // 执行撤销
    const resUndo = await dispatchSiteCommand('/undo', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resUndo.handled).toBe(true)
    expect(resUndo.action).toBe('undo')
    expect(resUndo.reply).toContain('已撤销批量移动')
    expect(mockDs.updateBookmark).toHaveBeenCalledWith('b2', { categoryId: 'uncategorized' })
    expect(mockDs.updateBookmark).toHaveBeenCalledWith('b3', { categoryId: undefined })

    // 再次撤销时无操作可撤销
    const resUndoEmpty = await dispatchSiteCommand('撤销', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resUndoEmpty.handled).toBe(true)
    expect(resUndoEmpty.reply).toContain('没有可撤销的站内操作')
  })

  // ── 14. 上下文感知：批量多选直接移动 ──
  it('感知 batchMode 勾选的书签并批量移动', async () => {
    mockUi.batchMode = true
    mockUi.batchSelected = ['b1']
    const resBatchMove = await dispatchSiteCommand('把选中的书签移动到 设计资源', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resBatchMove.handled).toBe(true)
    expect(resBatchMove.action).toBe('batch_move')
    expect(mockDs.updateBookmark).toHaveBeenCalledWith('b1', { categoryId: 'c2' })
    expect(mockUi.batchMode).toBe(false)
    expect(mockUi.batchSelected).toEqual([])
    expect(resBatchMove.reply).toContain('移入「设计资源」分类')
  })

  // ── 15. 上下文感知：当前分类查询 ──
  it('感知当前分类并汇报状态', async () => {
    mockUi.curCat = 'c1'
    const resCat = await dispatchSiteCommand('当前在看什么分类', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resCat.handled).toBe(true)
    expect(resCat.action).toBe('current_cat')
    expect(resCat.reply).toContain('前端开发')
  })

  // ── 16. mergeDuplicateBookmarks 查重合并与撤销 ──
  it('mergeDuplicateBookmarks 成功合并重复副本并可撤销', async () => {
    mockDs.deleteBookmark = vi.fn()
    mockDs.restoreBookmark = vi.fn()
    mockDs.bookmarks.push({ id: 'b_dup', title: 'Vue Dup', url: 'https://vuejs.org/' })

    const res = await mergeDuplicateBookmarks({ ds: mockDs, ui: mockUi, app: mockApp })
    expect(res.mergedCount).toBe(1)
    expect(mockDs.deleteBookmark).toHaveBeenCalledWith('b_dup')
  })

  it('mergeDuplicateBookmarks HITL：用户拒绝确认时不合并任何书签', async () => {
    const { showConfirm } = await import('../lib/toast.js')
    ;(showConfirm as any).mockResolvedValueOnce(false)
    mockDs.deleteBookmark = vi.fn()
    mockDs.bookmarks.push({ id: 'b_dup', title: 'Vue Dup', url: 'https://vuejs.org/' })

    const res = await mergeDuplicateBookmarks({ ds: mockDs, ui: mockUi, app: mockApp })
    expect(res.mergedCount).toBe(0)
    expect(res.message).toContain('已取消')
    expect(mockDs.deleteBookmark).not.toHaveBeenCalled()
  })

  it('mergeDuplicateBookmarks 能够智能将副本的有效分类继承至未分类的主书签', async () => {
    mockDs.deleteBookmark = vi.fn()
    mockDs.updateBookmark = vi.fn()
    mockDs.bookmarks.push({
      id: 'bm_main',
      title: 'Tool X',
      url: 'https://tool-x.com/',
      categoryId: 'uncategorized',
      useCount: 10,
    })
    mockDs.bookmarks.push({
      id: 'bm_dup_cat',
      title: 'Tool X Copy',
      url: 'https://tool-x.com/',
      categoryId: 'cat_tools',
      useCount: 0,
    })

    const res = await mergeDuplicateBookmarks({ ds: mockDs, ui: mockUi, app: mockApp })
    expect(res.mergedCount).toBe(1)
    expect(mockDs.deleteBookmark).toHaveBeenCalledWith('bm_dup_cat')
    expect(mockDs.updateBookmark).toHaveBeenCalledWith(
      'bm_main',
      expect.objectContaining({
        categoryId: 'cat_tools',
      }),
    )
  })

  // ── 17. /health 全库资产体检 ──
  it('/health 生成健康指数与诊断建议行动卡片', async () => {
    const res = await dispatchSiteCommand('/health', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(res.handled).toBe(true)
    expect(res.action).toBe('health')
    expect(res.reply).toContain('综合健康指数')
    expect(res.reply).toContain('待整理未分类')
    expect(res.actionCard).toBeDefined()
    expect(res.actionCard?.actionName).toBe('inbox_zero')
  })

  // ── 18. /inbox 智能归拢未分类预案 ──
  it('/inbox 识别待整理未分类书签并出具归类方案', async () => {
    const res = await dispatchSiteCommand('/inbox', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(res.handled).toBe(true)
    expect(res.action).toBe('inbox_zero')
    expect(res.reply).toContain('智能归拢分析完成')
    expect(res.actionCard?.actionName).toBe('apply_inbox_zero')
  })

  it('/inbox 有未分类但无可归建议时如实报数，不谎称「未分类为零」', async () => {
    const ds = {
      ...mockDs,
      categories: [
        { id: 'all', name: '全部' },
        { id: 'uncategorized', name: '未分类' },
        { id: 'cat-x', name: '邮箱' },
      ],
      bookmarks: [
        { id: 'u1', title: 'Zqxv', url: 'https://zqxv-unknown.example/', categoryId: 'uncategorized' },
        { id: 'u2', title: 'Wplm', url: 'https://wplm-unknown.example/', categoryId: '' },
      ],
      siblingGroups: [{ id: 'g1', name: 'Qrst', categoryId: 'uncategorized', bookmarkIds: [] }],
    }
    const res = await dispatchSiteCommand('/inbox', { ds: ds as any, ui: mockUi, app: mockApp })
    expect(res.action).toBe('inbox_zero')
    expect(res.reply).not.toContain('未分类为零')
    expect(res.reply).toContain('3 项')
    expect(res.actionCard).toBeUndefined()
  })

  it('/inbox 规则未命中的书签与笔记交给大模型，建议并入同一张草稿卡片', async () => {
    llmClassifyMock.mockResolvedValue({
      assignments: new Map([['b:u1', 'cat-x'], ['g:g1', 'cat-x']]),
      sentCount: 3,
    })
    const groups = [{ id: 'g1', name: 'Qrst', categoryId: 'uncategorized', bookmarkIds: [] }]
    const ds = {
      ...mockDs,
      categories: [
        { id: 'all', name: '全部' },
        { id: 'uncategorized', name: '未分类' },
        { id: 'cat-x', name: '邮箱' },
      ],
      categoryMap: { 'cat-x': { id: 'cat-x', name: '邮箱' } },
      bookmarks: [
        { id: 'u1', title: 'Zqxv', url: 'https://zqxv-unknown.example/', categoryId: 'uncategorized' },
        { id: 'u2', title: 'Wplm', url: 'https://wplm-unknown.example/', categoryId: '' },
      ],
      siblingGroups: groups,
      groupMap: { g1: groups[0] },
    }
    const res = await dispatchSiteCommand('/inbox', { ds: ds as any, ui: mockUi, app: mockApp })
    // 只把规则未命中的项送审：2 个书签 + 1 个笔记组
    const sent = llmClassifyMock.mock.calls[0][0].map((x: any) => x.id)
    expect(sent).toEqual(['b:u1', 'b:u2', 'g:g1'])
    expect(res.reply).toContain('AI 建议')
    expect(res.reply).toContain('笔记「Qrst」归入「邮箱」')
    expect(res.reply).toContain('另有 1 项')
    const items = (res.actionCard?.payload as any).diffPayload.items
    expect(items.map((i: any) => i.id).sort()).toEqual(['diff-gmove-g1', 'diff-move-u1'])
  })

  it('/inbox 笔记引用的未分类网址随笔记一起归类，不再漏在未分类', async () => {
    // 笔记组靠关键词命中「工具」，组内网址都是陌生域名、规则归不了
    llmClassifyMock.mockResolvedValue({ assignments: new Map(), sentCount: 0 })
    const groups = [{ id: 'g1', name: '文件格式转换 工具', categoryId: 'uncategorized', bookmarkIds: ['u1', 'u2'] }]
    const ds = {
      ...mockDs,
      categories: [{ id: 'all', name: '全部' }, { id: 'uncategorized', name: '未分类' }, { id: 'cat-t', name: '工具' }],
      categoryMap: { 'cat-t': { id: 'cat-t', name: '工具' } },
      bookmarks: [
        { id: 'u1', title: 'Zqxv', url: 'https://zqxv-unknown.example/', categoryId: 'uncategorized' },
        { id: 'u2', title: 'Wplm', url: 'https://wplm-unknown.example/', categoryId: 'uncategorized' },
      ],
      siblingGroups: groups,
      groupMap: { g1: groups[0] },
    }
    const res = await dispatchSiteCommand('/inbox', { ds: ds as any, ui: mockUi, app: mockApp })
    expect(res.reply).toContain('笔记「文件格式转换 工具」归入「工具」')
    expect(res.reply).not.toContain('另有')
    const items = (res.actionCard?.payload as any).diffPayload.items
    expect(items.map((i: any) => i.id).sort()).toEqual(['diff-gmove-g1', 'diff-move-u1', 'diff-move-u2'])
  })

  it('applyInboxZeroClustering 笔记已归类时，组内仍未分类的网址跟随笔记分类', async () => {
    const bms = [
      { id: 'u1', title: 'Zqxv', url: 'https://zqxv-unknown.example/', categoryId: 'uncategorized' },
      { id: 'u2', title: 'Wplm', url: 'https://wplm-unknown.example/', categoryId: 'uncategorized' },
    ]
    const ds = {
      ...mockDs,
      categories: [{ id: 'c1', name: '工具' }],
      bookmarks: bms,
      bookmarkMap: Object.fromEntries(bms.map((b) => [b.id, b])),
      siblingGroups: [{ id: 'g1', name: '文件格式转换', categoryId: 'c1', bookmarkIds: ['u1', 'u2'] }],
      updateBookmark: vi.fn((id: string, ch: any) => Object.assign(bms.find((b) => b.id === id)!, ch)),
    }
    const res = await applyInboxZeroClustering({ ds: ds as any, ui: mockUi, app: mockApp })
    // 跟随已有笔记分类，不必再问大模型
    expect(llmClassifyMock).not.toHaveBeenCalled()
    expect(res.movedCount).toBe(2)
    expect(res.remaining).toBe(0)
    expect(bms.map((b) => b.categoryId)).toEqual(['c1', 'c1'])
  })

  it('/inbox 超出单次上限的书签说明「没轮到」；下一轮先看没看过的', async () => {
    const mk = (id: string) => ({ id, title: `条目 ${id}`, url: `https://${id}.example.org`, categoryId: 'uncategorized' })
    const ds = {
      ...mockDs,
      siblingGroups: [],
      bookmarks: [mk('q1'), mk('q2'), mk('q3'), mk('q4')] as Bookmark[],
      bookmarkMap: { q1: mk('q1'), q2: mk('q2'), q3: mk('q3'), q4: mk('q4') },
    }
    // 单次只看前 2 条：q1 归入 c1，q2 拿不准，q3 / q4 没轮到
    llmClassifyMock.mockResolvedValueOnce({ assignments: new Map([['b:q1', 'c1']]), sentCount: 2, unsentIds: ['b:q3', 'b:q4'] })
    const first = await dispatchSiteCommand('/inbox', { ds: ds as any, ui: mockUi, app: mockApp })
    expect(first.reply).toContain('还有 2 项这次没轮到')
    expect(first.reply).toContain('另有 1 项没有把握归类')

    ds.bookmarks = ds.bookmarks.filter((b: Bookmark) => b.id !== 'q1')
    llmClassifyMock.mockResolvedValueOnce({ assignments: new Map(), sentCount: 2, unsentIds: ['b:q2'] })
    const second = await dispatchSiteCommand('/inbox', { ds: ds as any, ui: mockUi, app: mockApp })
    expect(llmClassifyMock.mock.calls[1]![0].map((x: { id: string }) => x.id)).toEqual(['b:q3', 'b:q4', 'b:q2'])
    // q2 上一轮看过，不再说它「没轮到」
    expect(second.reply).not.toContain('没轮到')
  })

  it('/inbox 大模型失败时如实报数并说明原因', async () => {
    llmClassifyMock.mockResolvedValue({ assignments: new Map(), sentCount: 1, error: '额度已用完' })
    const ds = {
      ...mockDs,
      categories: [{ id: 'all', name: '全部' }, { id: 'uncategorized', name: '未分类' }, { id: 'cat-x', name: '邮箱' }],
      bookmarks: [{ id: 'u1', title: 'Zqxv', url: 'https://zqxv-unknown.example/', categoryId: 'uncategorized' }],
      siblingGroups: [],
    }
    const res = await dispatchSiteCommand('/inbox', { ds: ds as any, ui: mockUi, app: mockApp })
    expect(res.reply).toContain('1 项')
    expect(res.reply).toContain('额度已用完')
    expect(res.actionCard).toBeUndefined()
  })

  it('/inbox 真正没有未分类时才回复「未分类为零」', async () => {
    const ds = {
      ...mockDs,
      categories: [{ id: 'all', name: '全部' }, { id: 'uncategorized', name: '未分类' }, { id: 'cat-x', name: '邮箱' }],
      bookmarks: [{ id: 'b1', title: 'Mail', url: 'https://mail.example/', categoryId: 'cat-x' }],
      siblingGroups: [],
    }
    const res = await dispatchSiteCommand('/inbox', { ds: ds as any, ui: mockUi, app: mockApp })
    expect(res.reply).toContain('未分类为零')
  })

  // ── 19. applyInboxZeroClustering 执行归拢与撤销 ──
  it('applyInboxZeroClustering 执行批量归类并登记可撤销记录', async () => {
    const res = await applyInboxZeroClustering({
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(res.movedCount).toBeGreaterThan(0)
    expect(mockDs.updateBookmark).toHaveBeenCalled()
    expect(mockApp.save).toHaveBeenCalled()

    // 撤销测试
    const resUndo = await dispatchSiteCommand('/undo', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resUndo.handled).toBe(true)
    expect(resUndo.reply).toContain('已撤销智能归类')
  })

  it('applyInboxZeroClustering HITL：用户拒绝确认时不移动任何书签', async () => {
    const { showConfirm } = await import('../lib/toast.js')
    vi.mocked(showConfirm).mockResolvedValueOnce(false)
    mockDs.updateBookmark = vi.fn()
    ;(mockApp.save as any).mockClear()

    const res = await applyInboxZeroClustering({
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(res.movedCount).toBe(0)
    expect(res.message).toContain('已取消')
    expect(mockDs.updateBookmark).not.toHaveBeenCalled()
    expect(mockApp.save).not.toHaveBeenCalled()
  })

  it('applyInboxZeroClustering 识别同站子页并建立 parentId 嵌套（子页跟随父级分类，可撤销）', async () => {
    const parent = { id: 'p1', title: 'OmoFun', url: 'https://omofun.com', categoryId: 'c1' } as Bookmark
    const child = {
      id: 's1',
      title: 'OmoFun 某番',
      url: 'https://omofun.com/v/123',
      categoryId: 'uncategorized',
    } as Bookmark
    mockDs.bookmarks.push(parent, child)
    mockDs.bookmarkMap.p1 = parent
    mockDs.bookmarkMap.s1 = child

    const res = await applyInboxZeroClustering({ ds: mockDs, ui: mockUi, app: mockApp })
    expect(res.nestedCount).toBe(1)
    expect(mockDs.bookmarkMap.s1.parentId).toBe('p1')
    // 子书签归属父卡片：分类跟随父级
    expect(mockDs.bookmarkMap.s1.categoryId).toBe('c1')

    // 撤销还原嵌套与分类
    const resUndo = await dispatchSiteCommand('/undo', { ds: mockDs, ui: mockUi, app: mockApp })
    expect(resUndo.handled).toBe(true)
    expect(mockDs.bookmarkMap.s1.parentId).toBeUndefined()
    expect(mockDs.bookmarkMap.s1.categoryId).toBe('uncategorized')
  })

  // ── 20. /pack 指令用法提示 ──
  it('/pack 无参数时返回主题工作台指令用法提示', async () => {
    const res = await dispatchSiteCommand('/pack', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(res.handled).toBe(true)
    expect(res.action).toBe('pack_workspace')
    expect(res.reply).toContain('生成主题笔记')
    expect(res.reply).toContain('/pack <主题名称>')
  })

  // ── 21. /pack <主题名> 与自然语言建工作台意图 ──
  it('/pack <主题名> 返回候选工具清单与工作台装配行动卡片', async () => {
    const resSlash = await dispatchSiteCommand('/pack 前端开发', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resSlash.handled).toBe(true)
    expect(resSlash.action).toBe('pack_workspace')
    expect(resSlash.reply).toContain('已为你规划「前端开发」主题笔记')
    expect(resSlash.actionCard).toBeDefined()
    expect(resSlash.actionCard?.actionName).toBe('create_topic_workspace')
    expect(resSlash.actionCard?.payload?.topic).toBe('前端开发笔记')

    // 自然语言的「帮我搭建 XX 工作台」已交大模型；同等能力经显式指令仍可用
    const resNl = await dispatchSiteCommand('帮我搭建一套独立开发者工具箱', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resNl.handled).toBe(false)

    const resSlash2 = await dispatchSiteCommand('/pack 独立开发者工具箱', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resSlash2.handled).toBe(true)
    expect(resSlash2.action).toBe('pack_workspace')
    expect(resSlash2.actionCard?.actionName).toBe('create_topic_workspace')
    expect(resSlash2.actionCard?.payload?.topic).toContain('独立开发者')
  })

  it('/pack 优先从库内已有分类提取真实书签装配工作台，杜绝盲目推荐无关外部书签', async () => {
    // mockDs 中已有分类「前端开发」(c1)，且其下有真实书签 b1 (Vue, https://vuejs.org)
    const res = await dispatchSiteCommand('/pack 前端开发', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })

    expect(res.handled).toBe(true)
    expect(res.reply).toContain('从「前端开发」分类现有收藏中甄选')
    const candidates = ((res.actionCard?.payload as any)?.candidates || []) as any[]
    expect(candidates.length).toBeGreaterThan(0)
    // 核心断言：首要候选必须是用户本地库已有的 Vue 书签，而不是 GitHub Explore 或其他外部占位！
    expect(candidates[0].title).toBe('Vue')
    expect(candidates[0].url).toBe('https://vuejs.org')
    expect(candidates[0].tag).toBe('前端开发')
    expect(candidates[0].categoryId).toBe('c1')
  })

  // ── 21.x 工作台名称后缀双语（i18n 硬编码回归锁）──
  it('/pack 工作台名称后缀跟随语言且不重复追加（en：Workspace）', async () => {
    setLocale('en-US')
    try {
      const resEn = await dispatchSiteCommand('/pack frontend', {
        ds: mockDs,
        ui: mockUi,
        app: mockApp,
      })
      expect(resEn.actionCard?.payload?.topic).toBe('frontend Note')

      // 已带后缀则原样返回，不得追加第二段后缀
      const resDup = await dispatchSiteCommand('/pack frontend Workspace', {
        ds: mockDs,
        ui: mockUi,
        app: mockApp,
      })
      expect(resDup.actionCard?.payload?.topic).toBe('frontend Workspace')
    } finally {
      setLocale('zh-CN')
    }
  })

  // ── 22. createTopicWorkspace 建组、存入书签、生成内嵌笔记与撤销 ──
  it('createTopicWorkspace 正确建组、存入书签、聚焦视图并支持 /undo 撤销', async () => {
    const candidates = [
      { title: 'Zeabur', url: 'https://zeabur.com', notes: '极速部署平台' },
      { title: 'Excalidraw', url: 'https://excalidraw.com', notes: '在线白板' },
    ]

    const res = await createTopicWorkspace('全栈开发', candidates, 'c1', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })

    expect(res.success).toBe(true)
    expect(res.group).not.toBeNull()
    expect(res.totalBookmarks).toBe(2)
    expect(mockDs.addBookmark).toHaveBeenCalledTimes(2)
    expect(mockDs.addGroup).toHaveBeenCalledTimes(1)
    expect(mockApp.save).toHaveBeenCalled()
    expect(mockUi.curCat).toBe('c1')
    expect(mockUi.focusedGroupId).toBe(res.group!.id)
    expect(res.group!.notes).toContain('group-inline-card')

    // 测试 /undo 撤销创建工作台
    const resUndo = await dispatchSiteCommand('/undo', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resUndo.handled).toBe(true)
    expect(resUndo.reply).toContain('已撤销创建主题笔记')
    expect(mockDs.deleteGroup).toHaveBeenCalledWith(res.group!.id)
    expect(mockUi.focusedGroupId).toBeNull()
  })

  // ── 23. /deadlink 包含失效链接时出具 Wayback 历史镜像与平替行动卡片 ──
  it('/deadlink 发现死链时输出 Wayback 历史快照链接与平替推荐 ActionCard', async () => {
    // 制造一个死链书签
    mockDs.bookmarks.push({
      id: 'b-dead',
      title: '旧版 Figma',
      url: 'https://figma.com/old-dead-page',
      categoryId: 'c2',
      attributes: { 'dead-link': true },
    } as unknown as Bookmark)
    mockDs.bookmarkMap['b-dead'] = mockDs.bookmarks[mockDs.bookmarks.length - 1]

    const res = await dispatchSiteCommand('/deadlink', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })

    expect(res.handled).toBe(true)
    expect(res.action).toBe('deadlinks')
    expect(res.reply).toContain('死链巡检报告')
    expect(res.reply).toContain('web.archive.org/web/*/')
    expect(res.actionCard).toBeDefined()
    expect(res.actionCard?.actionName).toBe('heal_deadlink')
    expect(res.actionCard?.payload?.deadBmId).toBe('b-dead')
  })

  // ── 24. healDeadlink 自愈失效书签并支持撤销 ──
  it('healDeadlink 将失效书签无缝替换为现役平替并支持 /undo 还原', async () => {
    mockDs.bookmarks.push({
      id: 'b-dead-2',
      title: '失效白板',
      url: 'https://dead-board.org',
      icon: '',
      notes: '旧白板',
      attributes: { 'dead-link': true },
    } as unknown as Bookmark)
    const deadBm = mockDs.bookmarks[mockDs.bookmarks.length - 1]
    mockDs.bookmarkMap['b-dead-2'] = deadBm

    const replacement = {
      title: 'Excalidraw',
      url: 'https://excalidraw.com',
      notes: '开源白板平替',
    }

    const res = await healDeadlink('b-dead-2', replacement, {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })

    expect(res.success).toBe(true)
    expect(mockDs.updateBookmark).toHaveBeenCalledWith(
      'b-dead-2',
      expect.objectContaining({
        title: 'Excalidraw',
        url: 'https://excalidraw.com',
        attributes: expect.objectContaining({
          'dead-link-healed': true,
        }),
      }),
    )
    expect(deadBm.attributes['dead-link']).toBeUndefined()

    // 撤销自愈
    const resUndo = await dispatchSiteCommand('/undo', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resUndo.handled).toBe(true)
    expect(resUndo.reply).toContain('已撤销平替自愈')
    expect(mockDs.updateBookmark).toHaveBeenCalledWith(
      'b-dead-2',
      expect.objectContaining({
        title: '失效白板',
        url: 'https://dead-board.org',
        attributes: expect.objectContaining({
          'dead-link': true,
        }),
      }),
    )
  })

  it('多级事务撤销栈：支持连续 /undo 多步回退并反馈剩余步数', async () => {
    // 动作 1：创建分类 A
    await dispatchSiteCommand('/cat add 音乐推荐', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })

    // 动作 2：创建分类 B
    await dispatchSiteCommand('/cat add 播客精选', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })

    // 第一次撤销（回退动作 2：播客精选）
    const undo1 = await dispatchSiteCommand('/undo', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(undo1.handled).toBe(true)
    expect(undo1.reply).toContain('播客精选')
    expect(undo1.reply).toContain('还可撤销 1 步操作')

    // 第二次撤销（回退动作 1：音乐推荐）
    const undo2 = await dispatchSiteCommand('/undo', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(undo2.handled).toBe(true)
    expect(undo2.reply).toContain('音乐推荐')
    expect(undo2.reply).not.toContain('还可撤销')

    // 第三次撤销：空栈
    const undo3 = await dispatchSiteCommand('/undo', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(undo3.reply).toContain('当前没有可撤销的站内操作')
  })

  it('双语自然语言：英文日常指令正常调度', async () => {
    // switch to dark mode
    const resTheme = await dispatchSiteCommand('switch to dark mode', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resTheme.handled).toBe(true)
    expect(mockUi.setThemeColor).toHaveBeenCalledWith('dark')

    // switch to list view
    const resView = await dispatchSiteCommand('switch to list view', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resView.handled).toBe(true)
    expect(mockUi.layoutMode).toBe('list')

    // health check
    const resHealth = await dispatchSiteCommand('health check', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resHealth.handled).toBe(true)
    expect(resHealth.action).toBe('health')

    // inbox zero
    const resInbox = await dispatchSiteCommand('inbox zero', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resInbox.handled).toBe(true)
    expect(resInbox.action).toBe('inbox_zero')
  })

  // ── 30. 自然语言定向移动整体交还大模型 ──
  it('「把 XX 移到 YY」不再由正则接管（LLM 侧有 manage_bookmarks.move）', async () => {
    // 初始 b1 (Vue) 在分类 c1 (前端开发)
    expect(mockDs.bookmarks.find((b: any) => b.id === 'b1')?.categoryId).toBe('c1')

    const res = await dispatchSiteCommand('把 Vue 移到 设计资源 分类', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })

    expect(res.handled).toBe(false)
    expect(mockDs.updateBookmark).not.toHaveBeenCalled()
    expect(mockDs.bookmarkMap.b1.categoryId).toBe('c1')
  })

  it('同类网站请求交给对话链路生成对比', async () => {
    const res = await dispatchSiteCommand('找类似 Excalidraw 的网站', {
      ds: mockDs, ui: mockUi, app: mockApp,
    })
    expect(res).toEqual({ handled: false, reply: '' })
  })

  // ── 32. 回归：模糊整理请求不得被「把 X 移到 Y」正则误吞 ──
  it('模糊整理请求（指代主体 + 口语目标）不接管，交回大模型', async () => {
    const res = await dispatchSiteCommand('将此书签移到合适的分类去，并补上合适标签', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    // 关键：不得产出「未找到名称包含《…》的分类」这类误导文案，也不得有副作用
    expect(res.handled).toBe(false)
    expect(res.reply).toBe('')
    expect(mockDs.updateBookmark).not.toHaveBeenCalled()
  })

  it('复合意图（移动 + 打标签）同样交回大模型', async () => {
    const res = await dispatchSiteCommand('把 Vue 移到 设计资源，并补上标签', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(res.handled).toBe(false)
    expect(mockDs.updateBookmark).not.toHaveBeenCalled()
  })

  it('目标像分类名但库里没有（真打错字）也交回大模型，不自行下结论', async () => {
    const res = await dispatchSiteCommand('把 Vue 移到 云服', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(res.handled).toBe(false)
    expect(mockDs.updateBookmark).not.toHaveBeenCalled()
  })

  // ── 33. 显式指令是本地引擎的唯一入口 ──
  it('显式 /cat、/pack 指令仍由确定性引擎执行', async () => {
    const resCat = await dispatchSiteCommand('/cat 测试分类', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resCat.handled).toBe(true)
    expect(resCat.action).toBe('category_add')

    const resPack = await dispatchSiteCommand('/pack 设计资源', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(resPack.handled).toBe(true)
    expect(resPack.action).toBe('pack_workspace')
  })

  it('对应的自然语言说法一律交回大模型', async () => {
    const queries = [
      '帮我创建分类来放工作用的东西',
      '新建分类：设计资源',
      '帮我搭建一套前端学习工作台',
      '帮我搭建一个前端学习工作台',
      '把所有未分类移到 前端开发',
      '将此书签移到 设计资源',
    ]
    for (const q of queries) {
      const res = await dispatchSiteCommand(q, { ds: mockDs, ui: mockUi, app: mockApp })
      expect(res.handled, `应交给大模型：${q}`).toBe(false)
    }
  })

  it('显式指令的文案不走裸 key', async () => {
    const res = await dispatchSiteCommand('/move uncategorized 前端开发', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(res.reply).not.toMatch(/aiCmd\./)
    for (const text of res.suggestedReplies ?? []) {
      expect(text).not.toMatch(/^aiCmd\./)
    }
    for (const step of res.steps ?? []) {
      expect(step.text).not.toMatch(/aiCmd\./)
    }
  })

  // ── 34. 唯一保留的参数提取：批量移动（依赖 UI 勾选状态，模型看不见）──
  it('批量模式下模糊目标不误报「未找到目标分类」，交回大模型', async () => {
    mockUi.batchMode = true
    mockUi.batchSelected = ['b1']
    const res = await dispatchSiteCommand('把这些书签移到合适的分类去，并补上合适标签', {
      ds: mockDs,
      ui: mockUi,
      app: mockApp,
    })
    expect(res.handled).toBe(false)
    expect(mockDs.updateBookmark).not.toHaveBeenCalled()
  })
})

describe('normalizeWorkspaceTopic — 主题笔记名称后缀', () => {
  it('中文主题追加「笔记」且不加空格；已以「笔记 / 工作台」结尾时不重复追加', async () => {
    const { normalizeWorkspaceTopic } = await import('../lib/ai/siteActions.js')
    setLocale('zh-CN')
    expect(normalizeWorkspaceTopic('前端开发')).toBe('前端开发笔记')
    expect(normalizeWorkspaceTopic('前端笔记')).toBe('前端笔记')
    expect(normalizeWorkspaceTopic('旧的前端工作台')).toBe('旧的前端工作台')
  })

  it('英文主题保留空格；已以 Note / Workspace 结尾时不重复追加', async () => {
    const { normalizeWorkspaceTopic } = await import('../lib/ai/siteActions.js')
    setLocale('en-US')
    try {
      expect(normalizeWorkspaceTopic('frontend')).toBe('frontend Note')
      expect(normalizeWorkspaceTopic('frontend note')).toBe('frontend note')
      expect(normalizeWorkspaceTopic('frontend Workspace')).toBe('frontend Workspace')
    } finally {
      setLocale('zh-CN')
    }
  })
})
