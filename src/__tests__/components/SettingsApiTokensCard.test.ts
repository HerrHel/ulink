/**
 * SettingsApiTokensCard.test.ts — 开放接口令牌管理卡片
 *
 * 锁定：未开通只显示 PRO 说明；创建成功后明文令牌只显示一次且不落盘（localStorage / sessionStorage）；
 * 「我已保存」后消失；吊销需确认，取消不调用；数量上限给出可理解的提示。
 */
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { setActivePinia, createPinia } from 'pinia'
import { mount, flushPromises } from '@vue/test-utils'
import { ref } from 'vue'

const rpcMock = vi.hoisted(() => vi.fn())
const toastMock = vi.hoisted(() => vi.fn())
const confirmMock = vi.hoisted(() => vi.fn())
const copyMock = vi.hoisted(() => vi.fn())
const features = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))

vi.mock('../../lib/dbApi.js', () => ({
  dbRpc: (fn: string, args?: unknown) => rpcMock(fn, args),
}))
const fnBase = vi.hoisted(() => ({ value: 'https://fn.example' }))
vi.mock('../../lib/cloudbase.js', () => ({ getCbFnBase: () => fnBase.value }))
vi.mock('../../lib/toast.js', () => ({ toast: toastMock, showConfirm: confirmMock }))
vi.mock('../../utils.js', () => ({ copyToClipboard: copyMock }))
vi.mock('../../composables/domain/useEntitlement.js', () => ({
  useEntitlement: () => ({ features: ref(features.value) }),
}))

import SettingsApiTokensCard from '../../components/shell/settings/SettingsApiTokensCard.vue'

const TOKEN = 'ulk_' + 'f'.repeat(64)
const ROW = { id: 'id-1', prefix: 'ulk_ffffffff', label: 'Claude', scopes: ['kb:read'], created_at: '2026-12-01T00:00:00Z', expires_at: '2027-03-01T00:00:00Z', last_used_at: null }

function rpcImpl(state: { rows: typeof ROW[]; create?: unknown }) {
  rpcMock.mockImplementation(async (fn: string) => {
    if (fn === 'list_my_api_tokens') return { data: state.rows, error: null }
    if (fn === 'create_my_api_token') return { data: state.create, error: null }
    if (fn === 'revoke_my_api_token') { state.rows = []; return { data: true, error: null } }
    return { data: null, error: { message: 'unknown' } }
  })
}

beforeEach(() => {
  setActivePinia(createPinia())
  rpcMock.mockReset(); toastMock.mockReset(); confirmMock.mockReset(); copyMock.mockReset()
  localStorage.clear(); sessionStorage.clear()
  fnBase.value = 'https://fn.example'
  features.value = { 'api.access': true, 'api.tokens.max': 5 }
})

describe('SettingsApiTokensCard', () => {
  it('未开通：只显示 PRO 说明，不显示创建入口，也不请求令牌列表', async () => {
    features.value = {}
    rpcImpl({ rows: [] })
    const w = mount(SettingsApiTokensCard)
    await flushPromises()
    expect(w.find('[data-testid="lv-api-not-entitled"]').exists()).toBe(true)
    expect(w.find('[data-testid="lv-api-create"]').exists()).toBe(false)
    expect(rpcMock).not.toHaveBeenCalled()
    await w.find('[data-testid="lv-api-upgrade"]').trigger('click')
    expect(w.emitted('upgrade')).toHaveLength(1)
  })

  it('显示 MCP 端点与已有令牌（只显示前缀）', async () => {
    rpcImpl({ rows: [ROW] })
    const w = mount(SettingsApiTokensCard)
    await flushPromises()
    expect(w.find('[data-testid="lv-api-endpoint"]').text()).toBe('https://fn.example/kb-api/mcp')
    expect(w.findAll('[data-testid="lv-api-token-row"]')).toHaveLength(1)
    expect(w.text()).toContain('ulk_ffffffff…')
  })

  it('创建：明文令牌只显示一次、不落盘；「我已保存」后消失；复制走剪贴板', async () => {
    const state = { rows: [] as typeof ROW[], create: { ok: true, token: TOKEN, id: 'id-1', prefix: 'ulk_ffffffff', expires_at: ROW.expires_at } }
    rpcImpl(state)
    const w = mount(SettingsApiTokensCard)
    await flushPromises()
    await w.find('[data-testid="lv-api-label"]').setValue('Claude 桌面版')
    state.rows = [ROW]
    await w.find('[data-testid="lv-api-create"]').trigger('click')
    await flushPromises()
    expect(rpcMock).toHaveBeenCalledWith('create_my_api_token', { p_label: 'Claude 桌面版', p_days: 90 })
    expect(w.find('[data-testid="lv-api-fresh-token"]').text()).toBe(TOKEN)
    const stored = JSON.stringify({ ...localStorage }) + JSON.stringify({ ...sessionStorage })
    expect(stored).not.toContain(TOKEN)

    await w.find('[data-testid="lv-api-copy"]').trigger('click')
    expect(copyMock).toHaveBeenCalledWith(TOKEN, expect.any(String))
    await w.find('[data-testid="lv-api-fresh-done"]').trigger('click')
    expect(w.find('[data-testid="lv-api-fresh"]').exists()).toBe(false)
    expect(w.html()).not.toContain(TOKEN)
  })

  it('写权限默认关闭，主动选「可新增」才传 p_write；建完回到只读，列表标出权限', async () => {
    const state = { rows: [] as typeof ROW[], create: { ok: true, token: TOKEN, id: 'id-1', prefix: 'ulk_ffffffff', expires_at: ROW.expires_at } }
    rpcImpl(state)
    const w = mount(SettingsApiTokensCard)
    await flushPromises()
    const access = w.find('[data-testid="lv-api-access"]')
    expect((access.element as HTMLSelectElement).value).toBe('read')
    const readSafety = w.find('[data-testid="lv-api-safety"]').text()
    await access.setValue('write')
    expect(w.find('[data-testid="lv-api-safety"]').text()).not.toBe(readSafety)
    state.rows = [{ ...ROW, scopes: ['kb:read', 'kb:write'] }]
    await w.find('[data-testid="lv-api-create"]').trigger('click')
    await flushPromises()
    expect(rpcMock).toHaveBeenCalledWith('create_my_api_token', { p_label: '', p_days: 90, p_write: true })
    expect((access.element as HTMLSelectElement).value).toBe('read')
    expect(w.find('[data-testid="lv-api-token-row"]').text()).toContain('可新增')
  })

  it('数量上限：提示上限数字，不显示新令牌', async () => {
    rpcImpl({ rows: [ROW], create: { ok: false, reason: 'too_many_tokens', max: 5 } })
    const w = mount(SettingsApiTokensCard)
    await flushPromises()
    await w.find('[data-testid="lv-api-create"]').trigger('click')
    await flushPromises()
    expect(toastMock).toHaveBeenCalledWith(expect.stringContaining('5'), false)
    expect(w.find('[data-testid="lv-api-fresh"]').exists()).toBe(false)
  })

  it('吊销：确认后调用并刷新；取消则不调用', async () => {
    const state = { rows: [ROW] }
    rpcImpl(state)
    const w = mount(SettingsApiTokensCard)
    await flushPromises()

    confirmMock.mockResolvedValueOnce(false)
    await w.find('[data-testid="lv-api-revoke"]').trigger('click')
    await flushPromises()
    expect(rpcMock).not.toHaveBeenCalledWith('revoke_my_api_token', expect.anything())

    confirmMock.mockResolvedValueOnce(true)
    await w.find('[data-testid="lv-api-revoke"]').trigger('click')
    await flushPromises()
    expect(rpcMock).toHaveBeenCalledWith('revoke_my_api_token', { p_id: 'id-1' })
    expect(w.findAll('[data-testid="lv-api-token-row"]')).toHaveLength(0)
  })
})

describe('接入 AI 客户端', () => {
  async function mountFresh() {
    rpcImpl({ rows: [ROW], create: { ok: true, token: TOKEN, id: 'id-1', prefix: 'ulk_ffffffff', expires_at: ROW.expires_at } })
    const w = mount(SettingsApiTokensCard)
    await flushPromises()
    expect(w.find('[data-testid="lv-api-connect"]').exists()).toBe(false)
    await w.find('[data-testid="lv-api-create"]').trigger('click')
    await flushPromises()
    return w
  }

  it('按客户端生成可直接粘贴的配置；Claude 应用在界面里填写，不给复制配置', async () => {
    const w = await mountFresh()
    await w.find('[data-testid="lv-api-copy-config"]').trigger('click')
    expect(copyMock.mock.calls[0][0]).toBe(`claude mcp add --transport http ulink https://fn.example/kb-api/mcp --header "Authorization: Bearer ${TOKEN}"`)

    await w.find('[data-testid="lv-api-client"]').setValue('json')
    await w.find('[data-testid="lv-api-copy-config"]').trigger('click')
    expect(JSON.parse(copyMock.mock.calls[1][0]).mcpServers.ulink).toEqual({
      type: 'http', url: 'https://fn.example/kb-api/mcp', headers: { Authorization: `Bearer ${TOKEN}` },
    })

    await w.find('[data-testid="lv-api-client"]').setValue('claude-app')
    expect(w.find('[data-testid="lv-api-copy-config"]').exists()).toBe(false)
    expect(w.find('[data-testid="lv-api-connect-hint"]').text()).toContain('API key')
  })

  it('接口不同源时不显示测试按钮（接口不开跨域，必然失败）', async () => {
    const w = await mountFresh()
    expect(w.find('[data-testid="lv-api-probe"]').exists()).toBe(false)
  })

  it('测试连接：带令牌真实读一次分类，成功 / 失效 / 断网各有说明', async () => {
    fnBase.value = window.location.origin
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const w = await mountFresh()
      const run = async () => {
        await w.find('[data-testid="lv-api-probe"]').trigger('click')
        await flushPromises()
        return w.find('[data-testid="lv-api-probe-result"]').text()
      }
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ categories: [{}, {}, {}] }), { status: 200 }))
      expect(await run()).toContain('3')
      const [url, init] = fetchMock.mock.calls[0]
      expect(url).toBe(`${window.location.origin}/kb-api/v1/categories`)
      expect(init.headers.Authorization).toBe(`Bearer ${TOKEN}`)
      fetchMock.mockResolvedValueOnce(new Response('{}', { status: 401 }))
      expect(await run()).toContain('无效')
      fetchMock.mockRejectedValueOnce(new TypeError('offline'))
      expect(await run()).toContain('连不上')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
