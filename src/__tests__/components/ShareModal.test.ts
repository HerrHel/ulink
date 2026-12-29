/**
 * @vitest-environment jsdom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import ShareModal from '../../components/modals/ShareModal.vue'
import { useUIStore } from '../../stores/ui.js'
import { useDataStore } from '../../stores/data.js'
import { useAuthStore } from '../../stores/auth.js'
import * as syncShare from '../../composables/domain/syncShare.js'
import * as sharePw from '../../composables/domain/useSharePassword.js'
import * as toastLib from '../../lib/toast.js'
import * as utils from '../../utils.js'

// 开启分享前组件会 fire-and-forget 调 syncImmediate()（不 await）。不桩掉的话它走默认
// CloudBase 同步端口：IDB 入队 → 加锁 → 推送失败 → console.warn，整条链会拖到本文件
// 跑完之后才打日志，撞上 vitest 清理 worker RPC（EnvironmentTeardownError，exit 1）。
// 本文件只验证弹窗交互，同步行为由 syncPushPull 等用内存端口专测。
vi.mock('../../composables/domain/useCloudSync.js', () => ({
  useCloudSync: () => ({ syncImmediate: vi.fn(async () => true) }),
}))

describe('ShareModal.vue — 分享管理弹窗', () => {
  let pinia: ReturnType<typeof createPinia>
  let ui: ReturnType<typeof useUIStore>
  let ds: ReturnType<typeof useDataStore>

  beforeEach(() => {
    pinia = createPinia()
    setActivePinia(pinia)
    ui = useUIStore()
    ds = useDataStore()
    const auth = useAuthStore()
    auth.user = { id: 'u-test-1', email: 'test@example.com' } as any

    // 注入假组数据
    ds.addGroup({
      id: 'g-test-1',
      name: '测试公开组',
      categoryId: 'uncategorized',
      icon: '',
      order: 0,
      isExpanded: false,
      attributes: {},
      bookmarkIds: ['b1', 'b2'],
      notes: '<p>组笔记内容</p>',
      useCount: 0,
      isPublic: false,
      updatedAt: 1000,
    } as any)

    // 注入分类数据
    ds.addCategory({
      id: 'c-test-1',
      name: '开发工具',
      icon: '',
      color: '',
      order: 0,
    } as any)

    vi.restoreAllMocks()
  })

  it('展示未公开的组信息及开启链接分享', async () => {
    ui.openShareModal('group', 'g-test-1')

    const setGroupPublicSpy = vi.spyOn(syncShare, 'setGroupPublic').mockResolvedValue(true)
    const copySpy = vi.spyOn(utils, 'copyToClipboard').mockImplementation(() => true)

    const wrapper = mount(ShareModal, {
      global: { plugins: [pinia] }
    })

    // 验证标题与组信息
    expect(wrapper.find('.modal-head h2').text()).toContain('分享笔记')
    expect(wrapper.find('.share-target-name').text()).toBe('测试公开组')
    expect(wrapper.find('.share-target-meta').text()).toContain('2')

    // 当前未公开
    expect(wrapper.find('.share-toggle-title').text()).toContain('当前处于私密状态')
    expect(wrapper.find('.share-disabled-section .btn-primary').text()).toContain('开启链接分享')

    // 点击开启链接分享
    await wrapper.find('.share-disabled-section .btn-primary').trigger('click')

    expect(setGroupPublicSpy).toHaveBeenCalledWith('g-test-1', true)
    expect(copySpy).toHaveBeenCalled()
  })

  it('处于分享状态的组：展示链接，支持复制与停止分享', async () => {
    // 设为公开组
    ds.groupMap['g-test-1'].isPublic = true
    ui.openShareModal('group', 'g-test-1')

    const setGroupPublicSpy = vi.spyOn(syncShare, 'setGroupPublic').mockResolvedValue(true)
    const confirmSpy = vi.spyOn(toastLib, 'showConfirm').mockResolvedValue(true)
    const copySpy = vi.spyOn(utils, 'copyToClipboard').mockImplementation(() => true)

    const wrapper = mount(ShareModal, {
      global: { plugins: [pinia] }
    })

    // 处于公开状态
    expect(wrapper.find('.share-toggle-title').text()).toContain('链接分享已开启')
    const input = wrapper.find<HTMLInputElement>('.share-link-input')
    expect(input.exists()).toBe(true)
    expect(input.element.value).toContain('g-test-1')

    // 复制链接
    await wrapper.find('.share-btn-copy').trigger('click')
    expect(copySpy).toHaveBeenCalledWith(expect.stringContaining('g-test-1'), expect.anything())

    // 点击停止分享
    await wrapper.find('.share-btn-stop').trigger('click')
    expect(confirmSpy).toHaveBeenCalled()
    expect(setGroupPublicSpy).toHaveBeenCalledWith('g-test-1', false)
  })

  it('分类分享：支持查询状态、生成与取消分类公开分享', async () => {
    ui.openShareModal('category', 'c-test-1')

    const getCatShareSpy = vi.spyOn(syncShare, 'getCategoryShareId').mockResolvedValue('share-cat-123')
    const deleteCatShareSpy = vi.spyOn(syncShare, 'deletePublicCategoryShare').mockResolvedValue(true)
    const confirmSpy = vi.spyOn(toastLib, 'showConfirm').mockResolvedValue(true)

    const wrapper = mount(ShareModal, {
      global: { plugins: [pinia] }
    })

    // 等待异步 checkCategoryShare
    await new Promise((r) => setTimeout(r, 10))
    await wrapper.vm.$nextTick()

    expect(getCatShareSpy).toHaveBeenCalledWith('c-test-1')
    expect(wrapper.find('.share-target-name').text()).toBe('开发工具')
    expect(wrapper.find('.share-toggle-title').text()).toContain('链接分享已开启')
    expect(wrapper.find<HTMLInputElement>('.share-link-input').element.value).toContain('share-cat-123')

    // 停止分类分享
    await wrapper.find('.share-btn-stop').trigger('click')
    expect(confirmSpy).toHaveBeenCalled()
    expect(deleteCatShareSpy).toHaveBeenCalledWith('c-test-1')
  })

  it('点击关闭按钮或遮罩能正确关闭弹窗', async () => {
    ui.openShareModal('group', 'g-test-1')
    const wrapper = mount(ShareModal, {
      global: { plugins: [pinia] }
    })

    expect(ui.modals.share).toBe(true)
    await wrapper.find('.modal-close').trigger('click')
    expect(ui.modals.share).toBe(false)
    expect(ui.shareModalTarget).toBeNull()
  })

  it('未登录时点击开启直接拦截，不调用远程 API 且仍是未分享状态', async () => {
    const auth = useAuthStore()
    auth.user = null // 模拟未登录

    ui.openShareModal('group', 'g-test-1')
    const setGroupPublicSpy = vi.spyOn(syncShare, 'setGroupPublic')

    const wrapper = mount(ShareModal, {
      global: { plugins: [pinia] }
    })

    // 点击开启分享
    await wrapper.find('.share-disabled-section .btn-primary').trigger('click')

    // 验证未调用远程接口，且仍停在未分享状态
    expect(setGroupPublicSpy).not.toHaveBeenCalled()
    expect(wrapper.find('.share-disabled-section').exists()).toBe(true)
  })

  it('快速切换分享组时，旧的访问密码状态请求晚返回不覆盖新目标状态', async () => {
    ds.addGroup({
      id: 'g-test-2',
      name: '第二个公开组',
      categoryId: 'uncategorized',
      icon: '',
      order: 1,
      isExpanded: false,
      attributes: {},
      bookmarkIds: [],
      notes: '',
      useCount: 0,
      isPublic: true,
      updatedAt: 1000,
    } as any)
    ds.groupMap['g-test-1'].isPublic = true

    let resolveFirst!: (val: any) => void
    const firstPromise = new Promise((r) => { resolveFirst = r })
    const stateSpy = vi.spyOn(sharePw, 'getSharePasswordState')
      .mockReturnValueOnce(firstPromise as any)
      .mockResolvedValueOnce({ ok: true, hasPassword: false })

    ui.openShareModal('group', 'g-test-1')
    const wrapper = mount(ShareModal, {
      global: { plugins: [pinia] }
    })
    await wrapper.vm.$nextTick()

    // 切换到 g-test-2（无密码）并先返回
    ui.openShareModal('group', 'g-test-2')
    await wrapper.vm.$nextTick()
    await new Promise((r) => setTimeout(r, 10))
    expect(wrapper.find('.share-password-state').classes()).not.toContain('on')

    // g-test-1 的旧响应晚返回 hasPassword: true，不应污染 g-test-2
    resolveFirst({ ok: true, hasPassword: true })
    await wrapper.vm.$nextTick()
    await new Promise((r) => setTimeout(r, 10))
    expect(stateSpy).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.share-password-state').classes()).not.toContain('on')
  })
})
