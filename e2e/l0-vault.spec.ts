/**
 * 私密空间（保险柜）E2E — 完整加密 UI 链路
 *
 * 测试策略：
 * - 真实 WebCrypto（PBKDF2 600K + AES-256-GCM），不注入 fake canary
 * - 单 test 串行跑完整链路（setup 昂贵，状态需跨步骤保留）
 * - 断言三层：UI 可见元素 + localStorage 键 + Pinia Store 状态
 *
 * 链路：初始独立 → 设置主密码 → 错密码拒绝 → 解锁进私密空间 → 返回主页重锁 → 存储隔离
 */
import { test, expect } from '@playwright/test'

const VAULT_PW = 'test-vault-pw-88' // ≥8 位
/** 私密空间里写入的书签：标题与网址都足够独特，便于在原始存储里搜明文 */
const SECRET_TITLE = 'E2E私密书签-QZ7X'
const SECRET_URL = 'https://secret-e2e-qz7x.example/path'

/** 直接读浏览器真实 IndexedDB（Dexie 库 linkvault / 表 data）里某个键存的原始值 */
async function readRawIdb(page: import('@playwright/test').Page, key: string): Promise<unknown> {
  return page.evaluate((k) => new Promise((resolve, reject) => {
    const req = indexedDB.open('linkvault')
    req.onerror = () => reject(req.error)
    req.onsuccess = () => {
      const db = req.result
      const tx = db.transaction('data', 'readonly')
      const get = tx.objectStore('data').get(k)
      get.onsuccess = () => { resolve(get.result?.value ?? null); db.close() }
      get.onerror = () => { reject(get.error); db.close() }
    }
  }), key)
}

/** 读 Pinia store 状态（通过 Vue app 实例） */
async function getStoreState(page: import('@playwright/test').Page) {
  return page.evaluate(() => {
    const app = (document.querySelector('#app') as any)?.__vue_app__
    if (!app) return null
    const pinia = app.config.globalProperties.$pinia
    if (!pinia) return null
    const ui = pinia._s.get('ui')
    const vault = pinia._s.get('vault')
    const data = pinia._s.get('data')
    return {
      curSpace: ui?.curSpace ?? null,
      isVaultEnabled: vault?.isVaultEnabled ?? null,
      isVaultUnlocked: vault?.isVaultUnlocked ?? null,
      bookmarkCount: data?.bookmarks?.length ?? null,
      categoryCount: data?.categories?.length ?? null,
    }
  })
}

test.beforeEach(async ({ page }) => {
  // 注入老用户标记（与 app.spec.ts 一致）；并锁定 zh-CN（CI 浏览器默认 en-US，i18n 断言按中文）
  await page.addInitScript(() => {
    localStorage.setItem('lv_setup_done', '1')
    localStorage.setItem('lv_locale', 'zh-CN')
  })
})

test('保险柜完整链路：设置 → 解锁 → 切换 → 返回 → 存储隔离', async ({ page }) => {
  await page.goto('/app')
  await expect(page.getByTestId('lv-card-grid')).toBeAttached({ timeout: 10000 })

  // ── Step 1：初始状态 ──
  const vaultCanary0 = await page.evaluate(() => localStorage.getItem('lv_vault_canary'))
  const e2eCanary0 = await page.evaluate(() => localStorage.getItem('lv_e2e_canary'))
  expect(vaultCanary0, '保险柜 canary 初始应为空').toBeNull()
  expect(e2eCanary0, '全局 E2E canary 初始应为空').toBeNull()

  await expect(page.locator('#btnManageCats')).toBeVisible()
  const state0 = await getStoreState(page)
  expect(state0?.curSpace).toBe('main')
  expect(state0?.isVaultEnabled).toBe(false)
  expect(state0?.isVaultUnlocked).toBe(false)

  // ── Step 2：设置私密空间密码 ──
  // btnVaultEntry 已移至管理分类弹窗内，需先打开弹窗
  await page.locator('#btnManageCats').click()
  await page.getByTestId('btnVaultEntry').click()
  const setupModal = page.getByTestId('lv-vault-setup-modal')
  await expect(setupModal).toBeVisible({ timeout: 5000 })

  // Step 2a：输入密码（≥8 位）
  await page.getByTestId('lv-vault-setup-password').fill(VAULT_PW)
  await page.getByTestId('lv-vault-setup-password2').fill(VAULT_PW)
  await page.getByTestId('lv-vault-setup-next').click()

  // 等待切换到 Step 2（Recovery Key 页面）
  await expect(page.locator('.recovery-key-box')).toBeVisible({ timeout: 5000 })

  // Step 2b：勾选"已保存 Recovery Key" → 确认开启（触发 PBKDF2 600K）
  // checkbox input 被 CSS 隐藏（appearance:none;width:0），点击 label 容器触发
  await page.locator('.check-chip').filter({ hasText: '我已保存恢复密钥' }).click()
  await page.getByTestId('lv-vault-setup-confirm').click()

  // Step 2c：完成页可见
  await expect(page.getByTestId('lv-vault-setup-done')).toBeVisible({ timeout: 15000 })

  // canary 落盘
  const vaultCanary1 = await page.evaluate(() => localStorage.getItem('lv_vault_canary'))
  expect(vaultCanary1, '设置后 lv_vault_canary 应非空').not.toBeNull()

  // 全局 E2E canary 仍为空（保险柜与全局 E2E 完全独立）
  const e2eCanary1 = await page.evaluate(() => localStorage.getItem('lv_e2e_canary'))
  expect(e2eCanary1, '保险柜设置不应写入 lv_e2e_canary').toBeNull()

  // Store：isVaultEnabled=true
  const state1 = await getStoreState(page)
  expect(state1?.isVaultEnabled).toBe(true)

  // 关闭设置模态 + 分类弹窗(onVaultEntry 在未启用时不关 CategoryModal)
  await page.getByTestId('lv-vault-setup-done').click()
  await expect(page.getByTestId('lv-vault-setup-modal')).not.toBeVisible({ timeout: 5000 })
  await page.evaluate(() => {
    const app = (document.querySelector('#app') as any).__vue_app__
    const pinia = app.config.globalProperties.$pinia
    pinia._s.get('ui').modals.category = false
  })

  // setup 完成后 vaultStore 已 isVaultUnlocked=true，需手动锁定以模拟"下次进入"场景
  await page.evaluate(() => {
    const app = (document.querySelector('#app') as any).__vue_app__
    const pinia = app.config.globalProperties.$pinia
    pinia._s.get('vault').lock()
  })

  // ── Step 3：解锁失败（错密码）→ 仍锁态 + 错误提示 ──
  await page.locator('#btnManageCats').click(); await page.getByTestId('btnVaultEntry').click()
  const unlockModal = page.getByTestId('lv-vault-unlock-password')
  await expect(unlockModal).toBeVisible({ timeout: 5000 })

  await unlockModal.fill('wrong-password-999')
  await page.getByTestId('lv-vault-unlock-submit').click()

  // 错误提示可见（PBKDF2 验证后返回 false）
  await expect(page.locator('.e2e-error').filter({ hasText: /私密空间密码错误/ })).toBeVisible({ timeout: 10000 })

  const state2 = await getStoreState(page)
  expect(state2?.isVaultUnlocked).toBe(false)
  expect(state2?.curSpace).toBe('main')

  // 关闭错误模态(通过 aria-label 定位到解锁模态框,避免多个"取消"按钮冲突)
  await page.getByLabel('进入私密空间').getByRole('button', { name: '取消' }).click()
  await expect(page.getByTestId('lv-vault-unlock-password')).not.toBeVisible({ timeout: 3000 })

  // ── Step 4：解锁成功 → 切到私密空间 + 数据集为空 ──
  await page.locator('#btnManageCats').click(); await page.getByTestId('btnVaultEntry').click()
  await page.getByTestId('lv-vault-unlock-password').fill(VAULT_PW)
  await page.getByTestId('lv-vault-unlock-submit').click()

  // 解锁成功 → switchSpace('vault') → curSpace=vault + btnBackToMain 可见
  await expect(page.getByTestId('btnBackToMain')).toBeVisible({ timeout: 15000 })

  const state3 = await getStoreState(page)
  expect(state3?.curSpace).toBe('vault')
  expect(state3?.isVaultUnlocked).toBe(true)
  // 私密空间首进：无示例书签（仅基础分类 CAT_ALL/CAT_UNCATEGORIZED 等）
  expect(state3?.bookmarkCount).toBe(0)
  expect(state3?.categoryCount).toBeGreaterThanOrEqual(2) // all + uncategorized

  // ── Step 4b：私密空间里写入一条书签（离开时 switchSpace 会把私密数据集加密落盘）──
  await page.evaluate(({ title, url }) => {
    const app = (document.querySelector('#app') as any).__vue_app__
    const ds = app.config.globalProperties.$pinia._s.get('data')
    ds.addBookmark({ id: 'e2e-secret-1', title, url, categoryId: 'uncategorized' })
    ds._syncMaps()
  }, { title: SECRET_TITLE, url: SECRET_URL })
  expect((await getStoreState(page))?.bookmarkCount).toBe(1)

  // ── Step 5：返回主页 → 重锁 + 数据集还原 ──
  await page.getByTestId('btnBackToMain').click()

  // 重锁 + curSpace=main + 管理分类按钮恢复
  await expect(page.locator('#btnManageCats')).toBeVisible({ timeout: 5000 })

  // switchSpace('main') 异步,等 curSpace 回归 main
  await page.waitForFunction(() => {
    const app = (document.querySelector('#app') as any)?.__vue_app__
    const pinia = app?.config?.globalProperties?.$pinia
    return pinia?._s?.get('ui')?.curSpace === 'main'
  }, { timeout: 5000 })

  const state4 = await getStoreState(page)
  expect(state4?.curSpace).toBe('main')
  expect(state4?.isVaultUnlocked).toBe(false)
  // 主页示例数据还原（DEFAULTS 含 7 个书签）
  expect(state4?.bookmarkCount).toBeGreaterThanOrEqual(7)

  // ── Step 6：存储键物理隔离 ──
  const mainKey = await page.evaluate(() => localStorage.getItem('linkvault_v2'))
  expect(mainKey, '主页 linkvault_v2 应有数据').not.toBeNull()

  // ── 加密 2.0：私密数据集在浏览器真实 IndexedDB 里只能是密文信封，且 localStorage 不留副本 ──
  const rawVault = await readRawIdb(page, 'linkvault_vault_v1') as Record<string, unknown> | null
  expect(rawVault, '离开私密空间后应已落盘').not.toBeNull()
  expect(rawVault?.__ulinkVault, '私密数据集应为密文信封').toBe(2)
  const rawText = JSON.stringify(rawVault)
  expect(rawText, 'IndexedDB 中不得出现私密书签标题明文').not.toContain(SECRET_TITLE)
  expect(rawText, 'IndexedDB 中不得出现私密书签网址明文').not.toContain('secret-e2e-qz7x')
  expect(await page.evaluate(() => localStorage.getItem('linkvault_vault_v1')), 'localStorage 不得保存私密数据集').toBeNull()
  // 主页数据集不受影响、也不含私密书签
  expect(mainKey).not.toContain(SECRET_TITLE)

  // canary 键隔离
  const vaultCanary2 = await page.evaluate(() => localStorage.getItem('lv_vault_canary'))
  const e2eCanary2 = await page.evaluate(() => localStorage.getItem('lv_e2e_canary'))
  expect(vaultCanary2).not.toBeNull()
  expect(e2eCanary2).toBeNull()

  // ── Step 7：再次解锁进入私密空间，密文从 IndexedDB 解回，书签仍在 ──
  await page.locator('#btnManageCats').click(); await page.getByTestId('btnVaultEntry').click()
  await page.getByTestId('lv-vault-unlock-password').fill(VAULT_PW)
  await page.getByTestId('lv-vault-unlock-submit').click()
  await expect(page.getByTestId('btnBackToMain')).toBeVisible({ timeout: 15000 })
  const titles = await page.evaluate(() => {
    const app = (document.querySelector('#app') as any).__vue_app__
    return app.config.globalProperties.$pinia._s.get('data').bookmarks.map((b: { title: string }) => b.title)
  })
  expect(titles).toEqual([SECRET_TITLE])
})
