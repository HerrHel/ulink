/**
 * CloudBase 同步链路 E2E（仅生产构建产物 = 线上形态）。
 *
 * 此前同步 E2E 只有 Supabase 形态（l1-sync-mock），线上实际走的 CloudBase rdb 链路
 *（syncRemotePort.cloudbase → js-sdk → PostgREST 风格网关）没有任何端到端覆盖。
 *
 * 做法：两个浏览器上下文 = 两台设备，共用 Node 侧同一个内存「云端数据库」
 *（e2e/helpers/cloudbaseMock.ts，复刻服务端墓地 / 防复活触发器），登录走真实 UI。
 *
 * 场景：
 *  1. 双设备往返：A 新建 → 云端 → B 登录拉到；B 改标题 → A 同步后看到
 *  2. 删除不复活：A 删除 → B 同步后消失，B 刷新、再同步都不会把它推回云端
 *  3. 离线编辑：断网期间新建不丢，恢复联网后自动补推
 *  4. 冲突：B 离线改、A 抢先改并同步 → B 联网后出冲突横幅，选「保留本地」后云端以 B 为准
 *  4a. 两端改同一条的不同内容 → 自动合并，不弹横幅，两边都看到两处修改
 *  4b. 同上，但 B 改完先刷新页面再联网 → 仍出冲突横幅，两边都不被静默覆盖
 *  4c. 移出组：A 把书签移出组 → B 同步后也移出，B 再改组不会把它带回来
 *  4c2. A 移出后，B 没刷新就在组里打字 → 卡片不会变成 A 上移不掉的占位
 *  4d. 他端离线几小时后才上传 → 一直开着的 A 不刷新、不全量同步也能拉到
 *  5. 云端故障：同步失败时数据留在本地队列，云端恢复后再同步即补齐
 */
import { test, expect } from '@playwright/test'
import { bookmarkRow, createCloudBaseBackend } from './helpers/cloudbaseMock'
import {
  card, createBookmark, deleteBookmark, findLive, grid, isProd, liveTitles, newDevice, renameBookmark, syncNow, waitOfflineReady, type Device,
} from './helpers/cloudbaseDevice'

test.describe('CloudBase 同步（仅 prod 构建）', () => {
  // 每条用例自建云端和设备，互不相干：文件内也并行，CI 分片才能把这个最慢的文件拆开
  test.describe.configure({ mode: 'parallel' })
  test.skip(!isProd, '同步链路以生产构建为准，只在 LV_E2E_PROD=1 跑（dev 套件虽已是 CloudBase 形态，避免 CI 重复跑两遍）')
  test.setTimeout(120000)

  let devices: Device[] = []
  test.afterEach(async () => {
    await Promise.all(devices.map((d) => d.context.close()))
    devices = []
  })

  test('双设备往返：A 新建 → B 拉到；B 改标题 → A 同步后看到', async ({ browser }) => {
    const backend = createCloudBaseBackend()
    const a = await newDevice(browser, backend)
    devices.push(a)

    await createBookmark(a.page, 'E2E甲书签', 'https://sync-a.example.com/')
    await syncNow(a.page)
    await expect.poll(() => liveTitles(backend), { timeout: 15000 }).toContain('E2E甲书签')
    const id = findLive(backend, 'E2E甲书签')!.id as string
    expect(findLive(backend, 'E2E甲书签')!.url).toBe('https://sync-a.example.com/')

    const b = await newDevice(browser, backend)
    devices.push(b)
    await expect(card(b.page, 'E2E甲书签')).toBeVisible({ timeout: 15000 })

    await renameBookmark(b.page, 'E2E甲书签', 'E2E甲书签-乙改')
    await syncNow(b.page)
    await expect.poll(() => backend.row('bookmarks', id)?.title, { timeout: 15000 }).toBe('E2E甲书签-乙改')

    await syncNow(a.page)
    await expect(card(a.page, 'E2E甲书签-乙改')).toBeVisible({ timeout: 15000 })
    await expect(card(a.page, 'E2E甲书签')).toHaveCount(1) // 只有改名后的那一张（hasText 子串匹配）
    // 同一 id，没有生成重复条目
    expect(backend.live('bookmarks').filter((r) => String(r.title).startsWith('E2E甲书签'))).toHaveLength(1)

    // 设置抽屉：显示已登录邮箱，同步状态文案不是「同步失败」
    // （2026-11-29 自 l1-sync-mock.spec.ts 的 happy path 迁入，Supabase 退役 P2-5）
    await a.page.getByTestId('lv-btn-settings').click()
    const drawer = a.page.getByTestId('lv-settings-drawer')
    await expect(drawer).toBeVisible({ timeout: 5000 })
    await expect(drawer.getByText(backend.user.email)).toBeVisible({ timeout: 5000 })
    const syncLabel = a.page.getByTestId('lv-sync-label')
    await expect(syncLabel).toBeVisible()
    await expect(syncLabel).not.toHaveText(/同步失败/)
    await a.page.keyboard.press('Escape')
    await expect(drawer).toBeHidden({ timeout: 3000 })
  })

  test('删除不复活：A 删除后，B 同步、刷新、再同步都不会把它推回云端', async ({ browser }) => {
    const backend = createCloudBaseBackend()
    backend.seed('bookmarks', bookmarkRow('cloud_del', '待删书签', 'https://del.example.com/', Date.now() - 60000))
    const a = await newDevice(browser, backend)
    const b = await newDevice(browser, backend)
    devices.push(a, b)
    await expect(card(a.page, '待删书签')).toBeVisible({ timeout: 15000 })
    await expect(card(b.page, '待删书签')).toBeVisible({ timeout: 15000 })

    await deleteBookmark(a.page, '待删书签')
    await syncNow(a.page)
    await expect.poll(() => liveTitles(backend), { timeout: 15000 }).not.toContain('待删书签')

    await syncNow(b.page)
    await expect(card(b.page, '待删书签')).toHaveCount(0, { timeout: 15000 })

    // B 刷新后（重新初始化同步）再手动同步：本地不应残留，更不能补推回云端
    await b.page.reload()
    await expect(grid(b.page)).toBeAttached({ timeout: 15000 })
    await syncNow(b.page)
    await b.page.waitForTimeout(2000)
    await expect(card(b.page, '待删书签')).toHaveCount(0)
    expect(liveTitles(backend)).not.toContain('待删书签')
  })

  test('离线编辑：断网期间新建的书签不丢，恢复联网后自动补推', async ({ browser }) => {
    const backend = createCloudBaseBackend()
    const a = await newDevice(browser, backend)
    devices.push(a)

    await waitOfflineReady(a.page)
    await a.context.setOffline(true)
    await createBookmark(a.page, 'E2E离线书签', 'https://offline.example.com/')
    // 越过自动推送的防抖窗口：离线时必然推不上去
    await a.page.waitForTimeout(4500)
    expect(liveTitles(backend)).not.toContain('E2E离线书签')

    await a.context.setOffline(false) // 触发 online 事件 → 先拉后推
    await expect.poll(() => liveTitles(backend), { timeout: 20000 }).toContain('E2E离线书签')
    await expect(card(a.page, 'E2E离线书签')).toBeVisible()
  })

  test('冲突：B 离线改、A 抢先改 → B 联网出冲突横幅，保留本地后云端以 B 为准', async ({ browser }) => {
    const backend = createCloudBaseBackend()
    backend.seed('bookmarks', bookmarkRow('cf1', '冲突原题', 'https://conflict.example.com/', Date.now() - 60000))
    const a = await newDevice(browser, backend)
    const b = await newDevice(browser, backend)
    devices.push(a, b)
    await expect(card(a.page, '冲突原题')).toBeVisible({ timeout: 15000 })
    await expect(card(b.page, '冲突原题')).toBeVisible({ timeout: 15000 })

    await waitOfflineReady(b.page)
    await b.context.setOffline(true)
    await renameBookmark(b.page, '冲突原题', '冲突-乙离线改')

    await renameBookmark(a.page, '冲突原题', '冲突-甲改')
    await syncNow(a.page)
    await expect.poll(() => backend.row('bookmarks', 'cf1')?.title, { timeout: 15000 }).toBe('冲突-甲改')

    await b.context.setOffline(false)
    const banner = b.page.getByTestId('lv-conflict-banner')
    await expect(banner).toBeVisible({ timeout: 20000 })
    // 横幅出现前，B 的离线修改不得静默覆盖云端
    expect(backend.row('bookmarks', 'cf1')?.title).toBe('冲突-甲改')

    // 横幅 UI：文案 + 该条冲突同时给出「保留本地」「使用云端」两个选项
    // （2026-11-29 自 l1-sync-mock.spec.ts 的冲突横幅用例迁入，Supabase 退役 P2-5）
    await expect(banner.getByText(/同步冲突/)).toBeVisible()
    const row = banner.locator('.conflict-item', { hasText: '冲突-乙离线改' })
    await expect(row).toHaveCount(1, { timeout: 5000 })
    await expect(row.getByTestId('lv-conflict-use-remote')).toBeVisible()
    const keepLocal = row.getByTestId('lv-conflict-keep-local')
    await expect(keepLocal).toBeVisible()

    await keepLocal.click()
    await expect(row).toHaveCount(0, { timeout: 5000 })
    // 唯一一条冲突处理完，横幅收起
    await expect(banner).toBeHidden({ timeout: 5000 })
    await expect(card(b.page, '冲突-乙离线改')).toBeVisible()
    await expect.poll(() => backend.row('bookmarks', 'cf1')?.title, { timeout: 20000 }).toBe('冲突-乙离线改')

    await syncNow(a.page)
    await expect(card(a.page, '冲突-乙离线改')).toBeVisible({ timeout: 15000 })
  })

  test('两端各改一项：B 离线改标题、A 改备注 → 自动合并，两边都看到两处修改', async ({ browser }) => {
    const backend = createCloudBaseBackend()
    backend.seed('bookmarks', bookmarkRow('mg1', '合并原题', 'https://merge.example.com/', Date.now() - 60000))
    const a = await newDevice(browser, backend)
    const b = await newDevice(browser, backend)
    devices.push(a, b)
    await expect(card(a.page, '合并原题')).toBeVisible({ timeout: 15000 })
    await expect(card(b.page, '合并原题')).toBeVisible({ timeout: 15000 })

    await waitOfflineReady(b.page)
    await b.context.setOffline(true)
    await renameBookmark(b.page, '合并原题', '乙改的标题')
    // 甲在另一台设备上改了备注（内容直接落在云端）
    backend.seed('bookmarks', { ...backend.row('bookmarks', 'mg1')!, notes: '甲改的备注', updated_at_num: Date.now() })
    await b.context.setOffline(false)

    await expect.poll(() => backend.row('bookmarks', 'mg1')?.title, { timeout: 20000 }).toBe('乙改的标题')
    expect(backend.row('bookmarks', 'mg1')?.notes).toBe('甲改的备注')
    await expect(card(b.page, '乙改的标题')).toContainText('甲改的备注', { timeout: 15000 })
    await expect(b.page.getByTestId('lv-conflict-banner')).toBeHidden()
    await syncNow(a.page)
    await expect(card(a.page, '乙改的标题')).toContainText('甲改的备注', { timeout: 15000 })
  })

  test('移出组：A 移出成员 → B 同步后也移出，B 再改这个组不会把它带回来', async ({ browser }) => {
    const backend = createCloudBaseBackend()
    const old = Date.now() - 60000
    backend.seed('bookmarks', bookmarkRow('m_keep', '留下的书签', 'https://keep.example.com/', old))
    backend.seed('bookmarks', bookmarkRow('m_out', '移出的书签', 'https://out.example.com/', old))
    const inline = (id: string) => `<span class="group-inline-card" data-bm-id="${id}"></span>`
    backend.seed('sibling_groups', {
      id: 'g_e2e', user_id: backend.user.sub, name: '成员测试组', category_id: 'uncategorized', icon: '', order: 0,
      is_expanded: false, attributes: { isGroup: true }, bookmark_ids: ['m_keep', 'm_out'],
      notes: `<p>${inline('m_keep')}${inline('m_out')}</p>`, use_count: 0, is_public: false,
      updated_at_num: old, pinned_at: null, deleted_at: null,
    })
    const members = () => backend.row('sibling_groups', 'g_e2e')?.bookmark_ids
    const a = await newDevice(browser, backend)
    const b = await newDevice(browser, backend)
    devices.push(a, b)
    const focused = (d: Device) => d.page.locator('.group-card-focus[data-group-id="g_e2e"]')
    for (const d of devices) {
      await d.page.locator('.group-card', { hasText: '成员测试组' }).locator('.group-card-icon').first().click()
      await expect(focused(d).locator('[data-bm-id="m_out"]').first()).toBeVisible({ timeout: 15000 })
    }
    const removeFromGroup = async (d: Device, id: string) => {
      await focused(d).locator(`.group-inline-card[data-bm-id="${id}"]`).first()
        .dispatchEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 300, clientY: 300 })
      await d.page.locator('#ctxMenu [data-action="delete"]').click()
    }

    await removeFromGroup(a, 'm_out')
    await syncNow(a.page)
    await expect.poll(members, { timeout: 15000 }).toEqual(['m_keep'])

    await syncNow(b.page)
    await expect(focused(b).locator('[data-bm-id="m_out"]')).toHaveCount(0, { timeout: 15000 })
    await expect(focused(b).locator('[data-bm-id="m_keep"]').first()).toBeVisible()

    // B 接着改这个组并推送：移出的成员不能跟着回到云端
    await removeFromGroup(b, 'm_keep')
    await syncNow(b.page)
    await expect.poll(members, { timeout: 15000 }).toEqual([])
    await syncNow(a.page)
    await a.page.waitForTimeout(1500)
    expect(members()).toEqual([])
    // 只是移出组，书签本身还在
    expect(liveTitles(backend)).toEqual(expect.arrayContaining(['留下的书签', '移出的书签']))
  })

  test('冲突：B 离线改完又刷新页面、A 抢先改 → B 联网仍出冲突横幅，两边都不丢', async ({ browser }) => {
    const backend = createCloudBaseBackend()
    backend.seed('bookmarks', bookmarkRow('cf2', '刷新原题', 'https://reload-conflict.example.com/', Date.now() - 60000))
    const a = await newDevice(browser, backend)
    const b = await newDevice(browser, backend)
    devices.push(a, b)
    await expect(card(a.page, '刷新原题')).toBeVisible({ timeout: 15000 })
    await expect(card(b.page, '刷新原题')).toBeVisible({ timeout: 15000 })

    // 只切断云端（页面本身仍能加载），等价于「网断了、刷新一下试试」
    const cutCloud = (r: import('@playwright/test').Route) => r.abort()
    const isCloud = (u: URL) => !['localhost', '127.0.0.1'].includes(u.hostname)
    await b.context.route(isCloud, cutCloud)
    await renameBookmark(b.page, '刷新原题', '刷新-乙改')
    // 等本地落盘（IndexedDB 写完才会更新这份缓存）再刷新：这里测的是冲突识别，不是抢在保存前刷新
    await expect.poll(() => b.page.evaluate(() => localStorage.getItem('linkvault_v2') ?? '')).toContain('刷新-乙改')
    await b.page.reload({ waitUntil: 'domcontentloaded' })
    await expect(card(b.page, '刷新-乙改')).toBeVisible({ timeout: 15000 })

    await renameBookmark(a.page, '刷新原题', '刷新-甲改')
    await syncNow(a.page)
    await expect.poll(() => backend.row('bookmarks', 'cf2')?.title, { timeout: 15000 }).toBe('刷新-甲改')

    await b.context.unroute(isCloud, cutCloud)
    await b.page.reload({ waitUntil: 'domcontentloaded' })
    const row = b.page.getByTestId('lv-conflict-banner').locator('.conflict-item', { hasText: '刷新-乙改' })
    await expect(row).toHaveCount(1, { timeout: 20000 })
    expect(backend.row('bookmarks', 'cf2')?.title).toBe('刷新-甲改')

    await row.getByTestId('lv-conflict-keep-local').click()
    await expect.poll(() => backend.row('bookmarks', 'cf2')?.title, { timeout: 20000 }).toBe('刷新-乙改')
  })

  test('移出组：A 移出后 B 没刷新就在组里打字，A 上不会冒出移不掉的卡片', async ({ browser }) => {
    const backend = createCloudBaseBackend()
    const old = Date.now() - 60000
    for (const id of ['m_keep', 'm_out', 'm_new']) backend.seed('bookmarks', bookmarkRow(id, `书签${id}`, `https://${id.replace('_', '-')}.example.com/`, old))
    const inline = (id: string) => `<span class="group-inline-card" data-bm-id="${id}"></span>`
    const group = (ids: string[], at: number) => ({
      id: 'g_e2e', user_id: backend.user.sub, name: '成员测试组', category_id: 'uncategorized', icon: '', order: 0,
      is_expanded: false, attributes: { isGroup: true }, bookmark_ids: ids,
      notes: `<p>${ids.map(inline).join('')}</p><p>正文</p>`, use_count: 0, is_public: false,
      updated_at_num: at, pinned_at: null, deleted_at: null,
    })
    backend.seed('sibling_groups', group(['m_keep', 'm_out'], old))
    const cloud = () => backend.row('sibling_groups', 'g_e2e')!
    const a = await newDevice(browser, backend)
    const b = await newDevice(browser, backend)
    devices.push(a, b)
    const focused = (d: Device) => d.page.locator('.group-card-focus[data-group-id="g_e2e"]')
    const inCard = (d: Device, id: string) => focused(d).locator(`.group-tiptap [data-bm-id="${id}"]`)
    for (const d of devices) {
      await d.page.locator('.group-card', { hasText: '成员测试组' }).locator('.group-card-icon').first().click()
      await expect(inCard(d, 'm_out')).toBeVisible({ timeout: 15000 })
    }
    const remove = async (d: Device, id: string) => {
      await inCard(d, id).dispatchEvent('contextmenu', { bubbles: true, cancelable: true, button: 2, clientX: 300, clientY: 300 })
      await d.page.locator('#ctxMenu [data-action="delete"]').click()
    }
    const type = async (d: Device, text: string) => {
      await focused(d).locator('.group-tiptap p', { hasText: '正文' }).click()
      await d.page.keyboard.press('End')
      await d.page.keyboard.type(text)
    }

    await remove(a, 'm_out')
    await expect.poll(() => cloud().bookmark_ids, { timeout: 15000 }).toEqual(['m_keep'])
    // B 没刷新、没手动同步，直接打字，靠自动推送
    await type(b, '乙写的')
    await expect.poll(() => String(cloud().notes), { timeout: 15000 }).toContain('乙写的')
    expect(String(cloud().notes)).not.toContain('m_out')
    await expect(inCard(b, 'm_out')).toHaveCount(0)
    // 光标没被打断：接着打的字还在原处
    await b.page.keyboard.type('继续')
    await expect(focused(b).locator('.group-tiptap')).toContainText('正文乙写的继续')
    await expect.poll(() => String(cloud().notes), { timeout: 15000 }).toContain('乙写的继续')
    await syncNow(a.page)
    await expect(focused(a).locator('.group-tiptap')).toContainText('乙写的继续', { timeout: 15000 })
    await expect(inCard(a, 'm_out')).toHaveCount(0)

    // 他端刚加入的卡片，也不会被 B 手里的旧笔记抹掉
    backend.seed('sibling_groups', { ...group(['m_keep', 'm_new'], Date.now()), notes: String(cloud().notes) + `<p>${inline('m_new')}</p>` })
    await type(b, '再写')
    await expect.poll(() => String(cloud().notes), { timeout: 15000 }).toContain('再写')
    expect(String(cloud().notes)).toContain('m_new')
    expect(cloud().bookmark_ids).toEqual(['m_keep', 'm_new'])
    await expect(inCard(b, 'm_new')).toBeVisible()
  })

  test('离线几小时后才上传：一直开着的设备不刷新也能拉到修改、新增和删除', async ({ browser }) => {
    const backend = createCloudBaseBackend()
    const hoursAgo = (h: number) => Date.now() - h * 3600_000
    backend.seed('bookmarks', bookmarkRow('late_edit', '离线前标题', 'https://late-edit.example.com/', hoursAgo(9)))
    backend.seed('bookmarks', bookmarkRow('late_del', '离线时删掉', 'https://late-del.example.com/', hoursAgo(9)))
    const a = await newDevice(browser, backend)
    devices.push(a)
    await expect(card(a.page, '离线前标题')).toBeVisible({ timeout: 15000 })

    // 首次同步的最后一步是核对云端 id；等它发出，之后的内容请求才都是增量
    const reads = (from = 0) => backend.requests.slice(from).filter((r) => (r.method === 'GET' && r.table === 'bookmarks') || r.table === 'sync_delta_v1')
    await expect.poll(() => reads().some((r) => r.query.includes('select=id&')), { timeout: 15000 }).toBe(true)

    // 他端此刻才上传：编辑时间是 3 小时前，写入时间由云端盖章
    backend.seed('bookmarks', bookmarkRow('late_edit', '离线时改名', 'https://late-edit.example.com/', hoursAgo(3)))
    backend.seed('bookmarks', bookmarkRow('late_new', '离线时新增', 'https://late-new.example.com/', hoursAgo(3)))
    backend.seed('bookmarks', { ...bookmarkRow('late_del', '离线时删掉', 'https://late-del.example.com/', hoursAgo(3)), deleted_at: new Date(hoursAgo(3)).toISOString() })
    const before = backend.requests.length
    await a.context.setOffline(true)
    await a.context.setOffline(false) // online 事件走常规增量拉取

    await expect(card(a.page, '离线时改名')).toBeVisible({ timeout: 15000 })
    await expect(card(a.page, '离线时新增')).toBeVisible()
    await expect(card(a.page, '离线时删掉')).toHaveCount(0)
    // 确实是增量请求，不是全量兜底
    const pulls = reads(before).filter((r) => !r.query.includes('select=id&'))
    expect(pulls.length).toBeGreaterThan(0)
    for (const r of pulls) expect(r.query).toContain('updated_at=gt.')
  })

  test('云端故障：同步失败时数据留在本地，云端恢复后再同步即补齐', async ({ browser }) => {
    const backend = createCloudBaseBackend()
    const a = await newDevice(browser, backend)
    devices.push(a)

    backend.down = true
    await createBookmark(a.page, 'E2E故障期书签', 'https://outage.example.com/')
    await syncNow(a.page)
    await a.page.waitForTimeout(2000)
    expect(liveTitles(backend)).not.toContain('E2E故障期书签')
    await expect(card(a.page, 'E2E故障期书签')).toBeVisible()

    backend.down = false
    await syncNow(a.page)
    await expect.poll(() => liveTitles(backend), { timeout: 20000 }).toContain('E2E故障期书签')
  })
})
