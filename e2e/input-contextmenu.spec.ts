import { test, expect, type Locator, type Page } from '@playwright/test'
import { stubExternalImages } from './helpers/stubExternalImages'

// 异步占位层也使用 .group-tiptap，等真实编辑器挂载后再测命中点。
const editableTipTap = '.group-tiptap[contenteditable="true"]'

test.beforeEach(async ({ page }) => {
  await page.addInitScript(() => {
    localStorage.setItem('lv_setup_done', '1')
    localStorage.setItem('lv_locale', 'zh-CN')
  })
  await stubExternalImages(page)
})

/**
 * 在真实 DOM 命中点上派发可取消的 contextmenu 事件，并验证：
 * 1. 事件未被 preventDefault() 拦截（浏览器原生粘贴/复制/剪切菜单可正常弹出）
 * 2. 未误弹出站点自定义 #ctxMenu
 * 3. 若传入 expectedSelector，验证命中目标确为可编辑输入框（防透明遮罩/宽高不足吞掉右键）
 */
async function checkNativeContextMenuAllowed(
  page: Page,
  locator: Locator,
  label: string,
  expectedSelector?: string,
  point?: { rx: number; ry: number },
): Promise<string | null> {
  try {
    await expect(locator, `${label} 应可见`).toBeVisible({ timeout: 5000 })
  } catch (e) {
    return `${label}: not visible (${(e as Error).message.split('\n')[0]})`
  }
  const box = await locator.evaluate(async (el) => {
    // 等待目标及其祖先（弹窗打开 / 密码槽 0fr→1fr 展开等）正在进行的有限时长 CSS 动画/过渡完成
    const animPromises: Promise<unknown>[] = []
    let anc: Element | null = el
    while (anc && anc !== document.documentElement) {
      for (const anim of anc.getAnimations()) {
        const timing = anim.effect?.getComputedTiming()
        const iters = timing?.iterations ?? 1
        if (iters !== Infinity && anim.playState === 'running') {
          animPromises.push(anim.finished)
        }
      }
      anc = anc.parentElement
    }
    if (animPromises.length) {
      await Promise.race([
        Promise.allSettled(animPromises),
        new Promise((resolve) => setTimeout(resolve, 1000)),
      ])
    }
    el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
    const r = el.getBoundingClientRect()
    let left = Math.max(0, r.left)
    let top = Math.max(0, r.top)
    let right = Math.min(window.innerWidth, r.right)
    let bottom = Math.min(window.innerHeight, r.bottom)
    let cur = el.parentElement
    while (cur && cur !== document.documentElement) {
      const cs = getComputedStyle(cur)
      const clipX = cs.overflowX === 'hidden' || cs.overflowX === 'clip' || cs.overflowX === 'auto' || cs.overflowX === 'scroll'
      const clipY = cs.overflowY === 'hidden' || cs.overflowY === 'clip' || cs.overflowY === 'auto' || cs.overflowY === 'scroll'
      if (clipX || clipY) {
        const cr = cur.getBoundingClientRect()
        if (clipX) {
          left = Math.max(left, cr.left)
          right = Math.min(right, cr.right)
        }
        if (clipY) {
          top = Math.max(top, cr.top)
          bottom = Math.min(bottom, cr.bottom)
        }
      }
      cur = cur.parentElement
    }
    if (right <= left || bottom <= top) return { x: r.left, y: r.top, width: r.width, height: r.height }
    return { x: left, y: top, width: right - left, height: bottom - top }
  })
  if (!box || box.width <= 0 || box.height <= 0) return `${label}: visible boundingBox is empty`
  const rx = point?.rx ?? 0.5
  const ry = point?.ry ?? 0.5
  const cx = box.x + box.width * rx
  const cy = box.y + box.height * ry

  const res = await page.evaluate(
    ({ x, y, sel }) => {
      const hit = document.elementFromPoint(x, y) as HTMLElement | null
      if (!hit) return { ok: false, reason: 'elementFromPoint returned null' }
      if (sel && !hit.matches(sel) && !hit.closest(sel)) {
        return {
          ok: false,
          reason: `hit ${hit.tagName}.${hit.className} instead of ${sel}`,
        }
      }
      const ev = new MouseEvent('contextmenu', {
        bubbles: true,
        cancelable: true,
        button: 2,
        clientX: x,
        clientY: y,
      })
      const dispatchResult = hit.dispatchEvent(ev)
      return {
        ok: dispatchResult && !ev.defaultPrevented,
        reason: ev.defaultPrevented ? `defaultPrevented=true on ${hit.tagName}.${hit.className}` : 'ok',
      }
    },
    { x: cx, y: cy, sel: expectedSelector },
  )

  if (!res.ok) return `${label}: ${res.reason}`
  const ctxVisible = await page.locator('#ctxMenu').isVisible()
  if (ctxVisible) return `${label}: #ctxMenu became visible!`
  return null
}

test.describe('全站输入框右键原生菜单与剪贴板兼容', () => {
  test('桌面端（主视图与弹窗）：搜索框、书签/登录/分类/标签/笔记弹窗、卡片行内编辑与 TipTap 右键均放行', async ({ page }) => {
    const errors: string[] = []
    const check = async (loc: Locator, label: string, sel?: string) => {
      const err = await checkNativeContextMenuAllowed(page, loc, label, sel)
      if (err) errors.push(err)
    }

    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/app')
    await expect(page.getByTestId('lv-card-grid')).toBeVisible({ timeout: 10000 })

    // 1. 顶栏搜索框
    await check(page.getByTestId('lv-search-input'), '顶栏搜索框', 'input')

    // 2. 新建书签弹窗（URL、标题、展开后的备注/图标）
    await page.keyboard.press('Control+n')
    const bmModal = page.getByTestId('lv-bm-modal')
    await expect(bmModal).toBeVisible()
    await check(page.getByTestId('lv-bm-url'), '书签 URL', 'input')
    await check(page.getByTestId('lv-bm-title'), '书签标题', 'input')
    await page.getByTestId('lv-bm-more-toggle').click()
    await check(page.locator('#bmNotes'), '书签备注', 'textarea')
    await check(page.locator('#bmIcon'), '书签图标 URL', 'input')
    await check(page.locator('#bmIconDark'), '书签深色图标 URL', 'input')
    await page.locator('.modal-mask.open .modal-close').first().click()
    await expect(bmModal).toBeHidden()

    // 3. 登录弹窗（邮箱、密码）
    await page.getByTestId('rail-user-card').click()
    await expect(page.locator('#authEmailInput')).toBeVisible()
    await check(page.locator('#authEmailInput'), '登录邮箱', 'input')
    await page.locator('#authTabPassword').click()
    await check(page.locator('#authPasswordInput'), '登录密码', 'input')
    await page.keyboard.press('Escape')

    // 4. 书签卡片行内编辑（双击 .card-notes 后变成 contenteditable="true"）
    const editableNoteCard = page.locator('.card:not(.group-card) .card-notes').first()
    await expect(editableNoteCard).toBeVisible()
    await editableNoteCard.dblclick()
    await expect(editableNoteCard).toHaveAttribute('contenteditable', 'true')
    await check(editableNoteCard, '书签行内编辑备注', '[contenteditable="true"]')
    await editableNoteCard.evaluate((el) => (el as HTMLElement).blur())

    // 5. 笔记编辑器（网格内 TipTap 与聚焦模式标题 + 正文）
    const groupEditor = page.locator('.group-card ' + editableTipTap).first()
    await check(groupEditor, '笔记网格 TipTap', editableTipTap)
    await page.locator('.group-card .card-titlewrap').first().click()
    await check(page.locator('.focus-title-input'), '聚焦模式笔记标题', '.focus-title-input')
    await check(page.locator('.group-card-focus ' + editableTipTap), '聚焦模式 TipTap', editableTipTap)
    await page.locator('.panel-title-group-icon').click()

    // 6. 分类管理弹窗（新建与行内重命名）+ 标签下拉 + 笔记编辑弹窗
    await page.getByTestId('btn-manage-cats').click()
    await expect(page.locator('#catModal')).toHaveClass(/open/)
    await check(page.locator('#catModal input').first(), '分类管理新建输入', 'input')
    await page.locator('#catModal .cat-list-item button[title="编辑"]').first().click()
    await check(page.locator('#catModal .cat-list-item input').first(), '分类重命名输入', 'input')
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')

    await page.locator('#btnAttrFilter').click()
    await check(page.locator('#attrSearchInput'), '标签搜索创建输入', 'input')
    await page.locator('body').click({ position: { x: 5, y: 5 } })

    await page.locator('.group-card button[title="编辑笔记"]').first().click()
    await check(page.locator('#geName'), '笔记编辑名称输入', 'input')
    await check(page.locator('#geIcon'), '笔记编辑图标输入', 'input')
    await page.keyboard.press('Escape')

    expect(errors).toEqual([])
  })

  test('桌面端（命令面板、AI 助手、设置反馈与批量模式）：右键放行且 Ctrl+A/C/X/V 剪贴板可用', async ({ page, context }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    const errors: string[] = []
    const check = async (loc: Locator, label: string, sel?: string) => {
      const err = await checkNativeContextMenuAllowed(page, loc, label, sel)
      if (err) errors.push(err)
    }

    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/app')
    await expect(page.getByTestId('lv-card-grid')).toBeVisible({ timeout: 10000 })

    // 1. 命令面板（CommandPalette 为异步分包：须等挂载后再发 Ctrl+K，并确认 .open 生效防穿透命中背景卡片）
    const cmdMask = page.locator('.cmd-mask')
    await expect(cmdMask).toBeAttached({ timeout: 5000 })
    await page.keyboard.press('Control+k')
    await expect(cmdMask).toHaveClass(/\bopen\b/, { timeout: 5000 })
    await check(page.getByTestId('lv-cmd-input'), '命令面板输入', 'input')
    await page.keyboard.press('Escape')

    // 2. 右侧 AI 助手抽屉（ChatInputDock）
    await page.locator('#btnToggleDetail').click()
    await check(page.locator('#detailPanel .chat-textarea'), 'AI 侧栏输入框', 'textarea')
    await page.locator('#detailPanel .chat-btn-icon').last().click()

    // 3. 沉浸式 AI 工作台
    await page.getByTestId('rail-item-ai').click()
    await check(page.locator('#aiWorkspace .capsule-minimal-textarea'), 'AI 工作台输入框', 'textarea')
    await page.locator('#railNav .rail-item').first().click()

    // 4. 设置面板输入（兑换码、AI 习惯、白名单、反馈弹窗）
    await page.getByTestId('lv-btn-settings').click()
    await expect(page.getByTestId('lv-settings-drawer')).toBeVisible()
    await check(page.locator('.sp-redeem-input'), '兑换码输入框', 'input')
    await page.getByTestId('settings-tab-ai').click()
    await page.getByTestId('lv-ai-habits-toggle').click()
    await check(page.getByTestId('lv-ai-manual-input'), 'AI 习惯输入框', 'input')
    await page.getByTestId('settings-tab-data').click()
    await check(page.locator('.sp-whitelist-input'), '白名单域名输入框', 'input')
    await page.getByTestId('settings-tab-about').click()
    await page.getByTestId('lv-settings-drawer').getByRole('button', { name: '反馈 / 建议' }).click()
    await check(page.locator('.sp-feedback-text'), '反馈内容框', 'textarea')
    await check(page.locator('#lv-feedback-contact'), '反馈联系方式框', 'input')
    await page.keyboard.press('Escape')
    await expect(page.locator('.sp-feedback-text')).toBeHidden()
    await page.keyboard.press('Escape')

    // 5. 批量模式下搜索框右键 + Ctrl+A / Ctrl+C / Ctrl+X / Ctrl+V 完整剪贴板闭环
    await page.locator('#btnBatchHeader').click()
    const searchInput = page.getByTestId('lv-search-input')
    await searchInput.fill('HelloWorld')
    await searchInput.focus()
    await page.keyboard.press('Control+a')
    const selText = await page.evaluate(() => {
      const el = document.activeElement as HTMLInputElement
      return el.value.slice(el.selectionStart ?? 0, el.selectionEnd ?? 0)
    })
    if (selText !== 'HelloWorld') errors.push(`批量模式 Ctrl+A 未全选输入框文本: "${selText}"`)

    await page.keyboard.press('Control+c')
    await page.keyboard.press('Control+x')
    await expect(searchInput).toHaveValue('')
    await page.keyboard.press('Control+v')
    await expect(searchInput).toHaveValue('HelloWorld')
    await check(searchInput, '批量模式下搜索框', 'input')

    // 6. 新建书签弹窗内剪贴板粘贴（Control+V）
    await page.keyboard.press('Escape') // 退出批量模式
    await searchInput.blur() // 失焦后全局 Ctrl+N 才生效（输入框聚焦时不拦截 Ctrl+N）
    await page.keyboard.press('Control+n')
    await expect(page.getByTestId('lv-bm-modal')).toBeVisible()
    const urlInput = page.getByTestId('lv-bm-url')
    await urlInput.focus()
    await page.keyboard.press('Control+v')
    await expect(urlInput).toHaveValue('HelloWorld')

    expect(errors).toEqual([])
  })

  test('窄屏 / 移动端 / 扩展侧边栏（≤768px）：所有输入框右键均放行原生菜单', async ({ page }) => {
    const errors: string[] = []
    const check = async (loc: Locator, label: string, sel?: string) => {
      const err = await checkNativeContextMenuAllowed(page, loc, label, sel)
      if (err) errors.push(err)
    }

    await page.setViewportSize({ width: 430, height: 800 })
    await page.goto('/app')
    await expect(page.getByTestId('lv-card-grid')).toBeVisible({ timeout: 10000 })

    // 1. 顶栏搜索框
    await check(page.getByTestId('lv-search-input'), '窄屏搜索框', 'input')

    // 2. 登录弹窗
    await page.getByTestId('header-login-btn').click()
    await check(page.locator('#authEmailInput'), '窄屏登录邮箱', 'input')
    await page.locator('#authTabPassword').click()
    await check(page.locator('#authPasswordInput'), '窄屏登录密码', 'input')
    await page.keyboard.press('Escape')
    await expect(page.locator('#authEmailInput')).toBeHidden()

    // 3. 新建书签弹窗
    await page.getByTestId('lv-add').click()
    await check(page.getByTestId('lv-bm-url'), '窄屏书签 URL', 'input')
    await check(page.getByTestId('lv-bm-title'), '窄屏书签标题', 'input')
    await page.keyboard.press('Escape')
    await expect(page.getByTestId('lv-bm-modal')).toBeHidden()

    // 4. 笔记聚焦模式（移动端聚焦后可编辑）
    await page.locator('.group-card .card-titlewrap').first().click()
    await check(page.locator('.focus-title-input'), '窄屏聚焦标题', '.focus-title-input')
    await check(page.locator('.group-card-focus ' + editableTipTap), '窄屏聚焦 TipTap', editableTipTap)

    expect(errors).toEqual([])
  })

  test('分享只读态下的登录弹窗输入框右键放行原生菜单', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/app?login=1#share/nonexistent-group-for-e2e')
    await expect(page.locator('#authEmailInput')).toBeVisible({ timeout: 10000 })

    const err1 = await checkNativeContextMenuAllowed(page, page.locator('#authEmailInput'), '分享态登录邮箱', 'input')
    expect(err1).toBeNull()
    await page.locator('#authTabPassword').click()
    const err2 = await checkNativeContextMenuAllowed(page, page.locator('#authPasswordInput'), '分享态登录密码', 'input')
    expect(err2).toBeNull()
  })

  test('验证码 6 格输入框（.code-boxes）任意角落右键均命中隐藏 input', async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 800 })
    await page.goto('/app?login=1')
    await expect(page.locator('#authEmailInput')).toBeVisible({ timeout: 10000 })

    const hitCheck = await page.evaluate(() => {
      const wrap = document.createElement('div')
      wrap.className = 'code-boxes'
      wrap.style.position = 'fixed'
      wrap.style.left = '20px'
      wrap.style.top = '20px'
      wrap.style.width = '338px'
      wrap.style.zIndex = '99999'
      const inp = document.createElement('input')
      inp.className = 'code-hidden-input'
      wrap.appendChild(inp)
      for (let i = 0; i < 6; i++) {
        const box = document.createElement('div')
        box.className = 'code-box'
        box.textContent = String(i)
        wrap.appendChild(box)
      }
      document.body.appendChild(wrap)
      const r = wrap.getBoundingClientRect()
      const ir = inp.getBoundingClientRect()
      const hitBottomRight = document.elementFromPoint(r.right - 10, r.bottom - 10)
      const hitTopLeft = document.elementFromPoint(r.left + 10, r.top + 10)
      wrap.remove()
      return {
        wrapW: r.width,
        wrapH: r.height,
        inpW: ir.width,
        inpH: ir.height,
        hitBRTag: hitBottomRight?.className,
        hitTLTag: hitTopLeft?.className,
      }
    })
    expect(hitCheck.inpW).toBeGreaterThanOrEqual(hitCheck.wrapW - 2)
    expect(hitCheck.inpH).toBeGreaterThanOrEqual(hitCheck.wrapH - 2)
    expect(hitCheck.hitBRTag).toContain('code-hidden-input')
    expect(hitCheck.hitTLTag).toContain('code-hidden-input')
  })
})
