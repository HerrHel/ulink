/**
 * e2e/app.spec.ts — LinkVault 核心用户流 E2E 测试
 *
 * 测试策略：
 * - 测试真实浏览器行为，不 mock 任何内部模块
 * - 覆盖关键用户路径：加载→查看→搜索→设置→分享路由
 * - 依赖 dev server（playwright.config.ts 自动启动）
 * - 优先 data-testid（lv-*）；右键菜单改用真实 dispatchEvent 断言，
 *   不再用「失败转 test.skip(true)」把失败洗成跳过（杜绝 silent pass）
 */
import { test, expect } from '@playwright/test'

// lv_setup_done：旧版首启欢迎弹窗的完成标记（弹窗已移除）。保留注入是因为落地页 landing.js
// 仍把它当「老用户」痕迹之一，模拟已用过一次的用户。
// 同时锁定 lv_locale=zh-CN：CI 无头浏览器 navigator.language 默认 en-US，i18n 会渲染
// 英文导致全文件中文文案断言（已锁定/解锁数据 等）失配——测试断言以中文为准。
test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('lv_setup_done', '1')
    localStorage.setItem('lv_locale', 'zh-CN')
  })
})

test.describe('LinkVault 核心功能', () => {

  test('应用加载并显示默认书签', async ({ page }) => {
    await page.goto('/app')
    await expect(page.locator('#app').first()).toBeAttached({ timeout: 15000 })
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 10000 })
    const errorOverlay = page.locator('.error-boundary-fallback')
    await expect(errorOverlay).not.toBeVisible()
    // 默认数据至少有一张卡
    await expect(page.locator('.bookmark-card, .group-card, .card').first()).toBeVisible({ timeout: 10000 })
    // 内容断言：默认种子书签确实渲染出标题（不是空壳卡片）；正则覆盖多张默认卡更抗数据微调
    await expect(page.getByTestId('lv-card-grid')).toContainText(/Steam|抖音|DeepSeek|QQ邮箱/)
  })

  test('分类导航工作', async ({ page }) => {
    await page.goto('/app')
    const grid = page.getByTestId('lv-card-grid')
    await expect(grid).toBeAttached({ timeout: 10000 })
    // 点具体分类（游戏平台）而非「全部」：只有切到子分类才能验证列表被过滤。
    // 仍限定在 #railNav 内，避免命中侧栏顶部的 AI 工作台入口（点它会切视图隐藏网格）。
    const navCat = page.locator('#railNav .rail-item[data-cat-id="game"]')
    await expect(navCat).toBeVisible({ timeout: 5000 })
    await navCat.click()
    await expect(grid).toBeAttached()
    // 文本变化断言：过滤后网格只含该分类的 Steam 卡，不再含其它分类的「抖音」。
    // 两条都是 web-first 断言，自动等待 Vue 重渲染，不引入 sleep / flaky。
    await expect(grid).toContainText('Steam')
    await expect(grid).not.toContainText('抖音')
  })

  test('布局切换（设置抽屉强断言）', async ({ page }) => {
    await page.goto('/app')
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 10000 })
    await page.getByTestId('lv-btn-settings').click()
    const settingsPanel = page.getByTestId('lv-settings-drawer')
    await expect(settingsPanel).toBeVisible({ timeout: 5000 })
    // 设置面板已改为左侧导航分栏，各区块默认隐藏 —— 断言前必须切到对应 tab。
    // 版本信息（vite define 构建时注入）：应显示非空版本号，供测试确认线上为最新构建
    await page.getByTestId('settings-tab-about').click()
    const versionEl = page.getByTestId('lv-app-version')
    await expect(versionEl).toBeVisible({ timeout: 5000 })
    await expect(versionEl).not.toHaveText('')
    // 布局切换按钮在「外观」tab 下
    await page.getByTestId('settings-tab-appearance').click()
    const listBtn = page.locator('button[title*="列表"], .sp-seg-btn').filter({ hasText: /.*/ }).last()
    await expect(listBtn).toBeVisible()
    await listBtn.click()
    await page.keyboard.press('Escape')
    await expect(settingsPanel).toBeHidden({ timeout: 3000 })
  })

  test('添加书签模态框可以打开并关闭', async ({ page }) => {
    await page.goto('/app')
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 10000 })
    await page.keyboard.press('Control+n')
    const modal = page.getByTestId('lv-bm-modal')
    await expect(modal).toBeVisible({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await expect(modal).toBeHidden({ timeout: 3000 })
  })

  // 真实 DOM 事件派发替代「失败转 skip」：click({button:'right'}) 在部分无头环境不触发
  // 原生 contextmenu，显式 dispatchEvent 让 document 级委托监听器一定收到；随后断言菜单出现，
  // 失败即失败，不再用 test.skip(true) 把失败洗成跳过。
  test('右键菜单显示', async ({ page }) => {
    await page.goto('/app')
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 10000 })
    const card = page.locator('.bookmark-card, .card, .group-card').first()
    await expect(card).toBeVisible({ timeout: 10000 })
    await card.dispatchEvent('contextmenu', {
      bubbles: true,
      cancelable: true,
      button: 2,
      clientX: 200,
      clientY: 200,
    })
    // 用稳定的 #ctxMenu 而非宽泛 .ctx-menu（后者会命中 FilterBar 里隐藏的 add-dropdown）
    const ctxMenu = page.locator('#ctxMenu')
    await expect(ctxMenu).toBeVisible({ timeout: 5000 })
    await expect(page.locator('.error-boundary-fallback')).not.toBeVisible()
  })

  test('搜索输入不崩溃且可清除', async ({ page }) => {
    await page.goto('/app')
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 10000 })
    const searchInput = page.getByTestId('lv-search-input')
    await expect(searchInput).toBeVisible({ timeout: 5000 })
    await searchInput.fill('GitHub')
    await expect(searchInput).toHaveValue('GitHub')
    // 内容断言：搜索（输入有 150ms 防抖）后结果集包含目标卡片、且不含无关卡片。
    // 两条都是 web-first 断言，自动等待防抖与 Vue 重渲染，不引入 sleep / flaky。
    const grid = page.getByTestId('lv-card-grid')
    await expect(grid).toContainText('GitHub', { timeout: 5000 })
    await expect(grid).not.toContainText('抖音', { timeout: 5000 })
    await searchInput.clear()
    await expect(searchInput).toHaveValue('')
  })

  test('键盘快捷键不崩溃', async ({ page }) => {
    await page.goto('/app')
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 10000 })
    await page.getByTestId('lv-btn-settings').click()
    await expect(page.getByTestId('lv-settings-drawer')).toBeVisible({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+n')
    await expect(page.getByTestId('lv-bm-modal')).toBeVisible({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await page.keyboard.press('Control+k')
    await expect(page.locator('.cmd-mask.open, .cmd-palette').first()).toBeVisible({ timeout: 5000 })
    await page.keyboard.press('Escape')
    await expect(page.locator('.error-boundary-fallback')).not.toBeVisible()
  })

  // M19：分享路由 — 进入主应用内分享只读态（加载/错误占位；成功态由 CardGrid 渲染）
  test('分享路由 #share/ 进入分享只读态', async ({ page }) => {
    await page.goto('/app#share/nonexistent-group-for-e2e')
    // 远端无数据时落错误态（loading → error），二者都挂在 .share-state 下
    await expect(page.locator('.share-state').first()).toBeVisible({ timeout: 15000 })
    await expect(page.locator('.error-boundary-fallback')).not.toBeVisible()
  })

  // 非法超长 gid 被白名单拒绝 → 不进分享态，落主应用
  test('分享路由非法超长 id 不进入分享态', async ({ page }) => {
    const long = 'a'.repeat(65)
    await page.goto(`/#share/${long}`)
    await expect(page.locator('.share-state')).not.toBeVisible({ timeout: 5000 })
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 10000 })
    await expect(page.locator('.error-boundary-fallback')).not.toBeVisible()
  })

  // 路径路由 /s/<gid>：与 hash 路由并行——SPA 启动时 detectShareRoute 识别
  // path 形式自动进入分享态。生产环境由 CF Pages Function SSR 注入 bundle，
  // 此处用 vite dev 仅验证 SPA 端的 path 路由识别。
  test('分享路径路由 /s/<gid> 触发只读态', async ({ page }) => {
    await page.goto('/s/nonexistent-group-path-route-e2e')
    await expect(page.locator('.share-state').first()).toBeVisible({ timeout: 15000 })
    await expect(page.locator('.error-boundary-fallback')).not.toBeVisible()
  })

  // 分类路径路由 /s/c/<share_id>
  test('分享分类路径路由 /s/c/<sid> 触发只读态', async ({ page }) => {
    await page.goto('/s/c/nonexistent-category-path-route-e2e')
    await expect(page.locator('.share-state').first()).toBeVisible({ timeout: 15000 })
    await expect(page.locator('.error-boundary-fallback')).not.toBeVisible()
  })

  // CSP media-src（docs/CSP_IMG_SRC_MODEL_20261208.md 第七节）：AI 附件读视频时长 / 抽帧用
  // URL.createObjectURL(file) 喂 <video>。未声明 media-src 时回落 default-src 'self'，不匹配 blob: → 静默拦截。
  // dev 走响应头 CSP、prod 预览走构建期 <meta> CSP，两种形态都必须放行。
  test('CSP 放行 blob: 视频（media-src）', async ({ page }) => {
    await page.goto('/app')
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 10000 })
    const violations = await page.evaluate(async () => {
      const seen: string[] = []
      const onViolation = (e: SecurityPolicyViolationEvent) => seen.push(`${e.effectiveDirective} <- ${e.blockedURI.slice(0, 8)}`)
      document.addEventListener('securitypolicyviolation', onViolation)
      const url = URL.createObjectURL(new Blob([new Uint8Array([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70])], { type: 'video/mp4' }))
      const v = document.createElement('video')
      v.preload = 'metadata'
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 1500)
        v.onerror = () => { clearTimeout(t); setTimeout(resolve, 100) }
        v.onloadedmetadata = () => { clearTimeout(t); resolve() }
        v.src = url
      })
      document.removeEventListener('securitypolicyviolation', onViolation)
      URL.revokeObjectURL(url)
      return seen
    })
    expect(violations.filter((s) => s.startsWith('media-src'))).toEqual([])
  })

  // #57（审计 2026-11-14）：原两条空函数 test.skip 既不执行、也无原因，是「占位假绿」。
  // 已删除，不保留 skip 掩盖；相关链路的覆盖归属如下：
  //   · 云同步成功路径 → e2e/cloudbase-sync.spec.ts（双设备往返 / 不复活 / 离线 / 冲突 / 故障，
  //     cloudbaseMock 内存云端，prod 构建常跑）；原 Supabase 形态的 l1-sync-mock / l2-sync-real
  //     已于 2026-11-29 删除（Supabase 退役 P2-5）。
  //   · 登录态 → cloudbaseMock + 真实 UI 密码登录（cloudbaseSession / cloudbaseDevice）覆盖；真 OTP 发送与验证码
  //     校验依赖真实短信/邮件通道，成本与 flake 高，e2e 有意不覆盖，
  //     相关逻辑由 src/__tests__ 的 auth 单测兜底。
  // 需要真 OTP 流时按 L2 §8 Track B 的手动 checklist 执行，不用空 test.skip 占位。

  // fake canary UI 门闩：仅证明 canary JSON 存在时设置页显示「已锁定」并弹出解锁模态。
  // 不测真实解密路径（见 e2e/l0-e2e-crypto.spec.ts）。
  test('E2E 锁定 UI 门闩（fake canary，非真加密）', async ({ page }) => {
    await page.addInitScript(() => {
      localStorage.setItem('lv_setup_done', '1')
      // 形状对齐 setupMasterPassword 写入：canary 字符串 + salt number[]
      localStorage.setItem('lv_e2e_canary', JSON.stringify({
        canary: 'deadbeef.deadbeef.deadbeef',
        salt: Array.from({ length: 32 }, (_, i) => i),
      }))
    })
    await page.goto('/app')
    await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 10000 })

    await page.getByTestId('lv-btn-settings').click()
    const settingsPanel = page.getByTestId('lv-settings-drawer')
    await expect(settingsPanel).toBeVisible({ timeout: 5000 })

    // canary 注入生效 → E2E enabled 且未解锁，状态文案为「已锁定」
    await expect(page.getByTestId('lv-e2e-status')).toHaveText('已锁定', { timeout: 5000 })

    const unlockBtn = page.getByTestId('lv-e2e-unlock-btn')
    await expect(unlockBtn).toBeVisible({ timeout: 5000 })
    await unlockBtn.click()

    // 解锁模态弹出：标题「解锁数据」+ 主密码输入框
    await expect(page.getByText('解锁数据').first()).toBeVisible({ timeout: 5000 })
    await expect(page.getByTestId('lv-e2e-unlock-password')).toBeVisible()
    await expect(page.locator('.error-boundary-fallback')).not.toBeVisible()
  })
})
