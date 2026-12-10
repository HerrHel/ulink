/**
 * 浏览器扩展结构护栏（2.0：侧边栏 = 主站 iframe 壳；2.1：在网页上保存密码）
 *
 * 1.x 的侧边栏是自带 CloudBase SDK 的独立书签客户端；2.0 起改为嵌入 /app?mode=panel，
 * 扩展不再直连数据库。这里锁住：旧客户端不回流、权限不扩张、协议与主站一致、消息来源校验不丢；
 * 2.1 另锁：读取网站的权限只能是可选的、登录识别只在同意后动态注册、密码只在内存、权限申请必须同步。
 */
import { describe, it, expect } from 'vitest'
import fs from 'fs'
import path from 'path'
import * as bridge from '../../../extension/panel-bridge.js'
import { EXT_MSG_NS, EXT_MSG_VERSION } from '../../lib/extPanel'

const read = (f: string) => fs.readFileSync(path.resolve('extension', f), 'utf8')

describe('扩展结构护栏', () => {
  it('1. 旧的独立书签客户端与视频深度解析均已删除', () => {
    for (const f of [
      'lib', 'config.js', 'crypto.js', 'auth-flow.js', 'notes-update.js', 'keypress.js',
      'sidepanel-match.js', 'icons.js', 'save-payload.js',
      'video-extract.html', 'video-extract.js', 'video-extract.css', 'douyin-hook.js',
    ]) {
      expect(fs.existsSync(path.resolve('extension', f)), f + ' 应已删除').toBe(false)
    }
    const all = ['background.js', 'sidepanel.js', 'sidepanel.html', 'panel-bridge.js', 'login-core.js', 'login-detect.js', 'login-prompt.js'].map(read).join('\n')
    // 扩展内不得再出现直连数据库 / 认证的代码
    expect(all).not.toMatch(/cloudbase|supabase|createClient|\.from\(['"]bookmarks['"]\)|signInWithOtp|setSession/i)
    expect(all).not.toContain('deep-extract-video')
  })

  it('2. 权限不扩张：无 tabs、无静态内容脚本；必需 host 只有主站，读取网站只能是可选权限', () => {
    const m = JSON.parse(read('manifest.json'))
    expect(m.version).toBe('2.1.0')
    // storage 只存「此网站不再询问」的域名列表；不加 tabs
    expect([...m.permissions].sort()).toEqual(['activeTab', 'contextMenus', 'scripting', 'sidePanel', 'storage'])
    // 必需权限里加读取网站会让已安装用户更新时被浏览器停用：只能放 optional，且只要 http / https
    expect(m.host_permissions).toEqual(['https://ulink.ren/*'])
    expect(m.optional_host_permissions).toEqual(['http://*/*', 'https://*/*'])
    expect(m.content_scripts).toBeUndefined()
    // 网页里只允许嵌入提示框这一个页面
    expect(m.web_accessible_resources).toEqual([{ resources: ['login-prompt.html'], matches: ['http://*/*', 'https://*/*'] }])
    expect(m.side_panel.default_path).toBe('sidepanel.html')
    expect(m.sidebar_action.default_panel).toBe('sidepanel.html')
  })

  it('3. 协议命名空间 / 版本与主站 src/lib/extPanel.ts 一致', () => {
    expect(bridge.MSG_NS).toBe(EXT_MSG_NS)
    expect(bridge.MSG_VERSION).toBe(EXT_MSG_VERSION)
  })

  it('4. 侧边栏只认 iframe 自身发来的消息，并按主站 origin 定向发送', () => {
    const sp = read('sidepanel.js')
    expect(sp).toContain('if (e.source !== frame.contentWindow) return')
    expect(sp).toContain('parseAppMessage(e.origin, e.data, APP_ORIGIN)')
    expect(sp).toContain('frame.contentWindow.postMessage(message, APP_ORIGIN)')
    expect(sp).not.toMatch(/postMessage\([^)]*'\*'\)/)
  })

  it('5. 后台与侧边栏都只接受本扩展自身的 runtime 消息', () => {
    expect(read('background.js')).toContain('sender.id !== chrome.runtime.id')
    expect(read('sidepanel.js')).toContain('sender.id !== chrome.runtime.id')
  })

  it('6. 快捷键 / 右键在手势内同步打开侧边栏，打不开时退回新标签保存', () => {
    const bg = read('background.js')
    expect(bg).toMatch(/function saveViaPanel\(tab, override\) \{\s*const opened = openPanel\(tab\)/)
    expect(bg).toContain('openPwaWithUrl(payload.url')
    expect(bg).toContain("chrome.runtime.sendMessage({ type: 'PANEL_SAVE', save })")
    expect(bg).toContain("msg.type === 'PANEL_READY'")
  })

  it('7. 词条两种语言同构，且每个被引用的键都存在', () => {
    const zh = JSON.parse(read('_locales/zh_CN/messages.json'))
    const en = JSON.parse(read('_locales/en/messages.json'))
    expect(Object.keys(zh).sort()).toEqual(Object.keys(en).sort())
    const src = ['manifest.json', 'background.js', 'sidepanel.js', 'sidepanel.html', 'login-prompt.html', 'login-prompt.js'].map(read).join('\n')
    const keys = new Set<string>([
      ...[...src.matchAll(/__MSG_(\w+)__/g)].map((m) => m[1]),
      ...[...src.matchAll(/getMessage\('(\w+)'\)/g)].map((m) => m[1]),
      ...[...src.matchAll(/data-i18n="(\w+)"/g)].map((m) => m[1]),
      ...[...src.matchAll(/msg\('(\w+)'\)/g)].map((m) => m[1]),
    ])
    keys.delete('@@ui_locale')
    for (const k of keys) {
      expect(zh[k]?.message, 'zh 缺 ' + k).toBeTruthy()
      expect(en[k]?.message, 'en 缺 ' + k).toBeTruthy()
    }
  })

  it('8. 扩展页面无内联脚本（MV3 CSP）', () => {
    for (const f of ['sidepanel.html', 'login-prompt.html']) {
      const html = read(f)
      expect(html, f).not.toMatch(/<script(?![^>]*\bsrc=)[^>]*>/)
      expect(html, f).not.toMatch(/\son[a-z]+=/i)
    }
  })

  it('9. 登录识别只在同意后由后台动态注册，注册前确认权限；主站自己的网站除外', () => {
    const bg = read('background.js')
    expect(bg).toMatch(/async function enableLoginDetect\(\) \{\s*if \(!\(await chrome\.permissions\.contains\(\{ origins: SITE_ORIGINS \}\)\)\) return false/)
    expect(bg).toContain("js: ['login-core.js', 'login-detect.js']")
    expect(bg).toContain("excludeMatches: ['https://ulink.ren/*']")
    // 开启 / 关闭只认侧边栏页面发来的消息
    expect(bg).toMatch(/if \(page === 'sidepanel\.html'\) \{\s*if \(msg\.type === 'ENABLE_LOGIN_DETECT'\)/)
    // 浏览器设置里撤权：停止识别
    expect(bg).toContain('chrome.permissions.onRemoved.addListener')
  })

  it('10. 密码只在后台内存里：持久存储只写「不再询问」的域名', () => {
    const bg = read('background.js')
    // 每一处持久写入都只写 NEVER_KEY（域名列表）
    const writes = [...bg.matchAll(/chrome\.storage\.\w+\.set\(/g)].length
    const neverWrites = [...bg.matchAll(/chrome\.storage\.local\.set\(\{ \[NEVER_KEY\]: never\.slice\(-500\) \}\)/g)].length
    expect(writes).toBe(1)
    expect(neverWrites).toBe(1)
    for (const f of ['login-detect.js', 'login-prompt.js', 'sidepanel.js']) expect(read(f), f).not.toMatch(/storage\.(local|sync|session)/)
    // 提示框只拿域名与用户名
    expect(bg).toContain('sendResponse(c ? { host: c.host, username: c.username } : null)')
  })

  it('11. 网址以浏览器给的 sender.tab.url 为准，内容脚本只报用户名与密码；提示框只认自己的页面', () => {
    const bg = read('background.js')
    expect(bg).toContain("msg.type === 'LOGIN_CAPTURED' && !page && tabId != null && sender.frameId === 0")
    expect(bg).toContain('const url = sender.tab.url || sender.url')
    for (const t of ['PROMPT_INFO', 'PROMPT_SAVE', 'PROMPT_DISMISS']) {
      expect(bg).toContain(`msg.type === '${t}' && page === 'login-prompt.html'`)
    }
  })

  it('12. 提示框地址不带任何数据（网页读得到 iframe 的 src）', () => {
    expect(read('login-detect.js')).toContain("frame.src = api.runtime.getURL('login-prompt.html')")
    expect(read('login-prompt.js')).not.toMatch(/location\.(search|hash)|URLSearchParams/)
  })

  it('13. 「同意并开启」：侧边栏收到消息后同步申请浏览器权限（中间不能有 await）', () => {
    const sp = read('sidepanel.js')
    const fn = sp.slice(sp.indexOf('function onConsentRequest()'), sp.indexOf('request.then('))
    expect(fn).toContain('chrome.permissions.request({ origins: SITE_ORIGINS })')
    expect(fn).not.toMatch(/\bawait\b|\.then\(/)
    expect(sp).toMatch(/m\.type === 'consent-request'\) \{\s*onConsentRequest\(\)/)
  })

  it('14. 网页提示框里点「保存」：先同步打开侧边栏，再交给后台', () => {
    const p = read('login-prompt.js')
    expect(p).toMatch(/getElementById\('save'\)\.addEventListener\('click', \(\) => \{\s*openPanel\(\)\s*chrome\.runtime\.sendMessage\(\{ type: 'PROMPT_SAVE' \}\)/)
  })
})
