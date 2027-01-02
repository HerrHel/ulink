/** 手机后台前端（原生 JS）。数据只经 textContent 落到页面，用户提交的内容不会被当成 HTML。 */
const $ = (id) => document.getElementById(id)
const REFRESH_MS = 30000

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (v === true) el.setAttribute(k, '')
    else if (v !== false && v != null) el.setAttribute(k, v)
  }
  el.append(...children.flat().filter((c) => c != null && c !== false && c !== '').map((c) => (c instanceof Node ? c : String(c))))
  return el
}

/** 底部导航图标，与本机后台 scripts/admin/public/app.js 同一套 */
const ICONS = {
  overview: 'M3 3h7v9H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 16h7v5H3z',
  users: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  orders: 'M3 5h18a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM1 10h22',
  codes: 'M20 12v10H4V12M2 7h20v5H2zM12 22V7M12 7H7.5a2.5 2.5 0 1 1 0-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 1 0 0-5C13 2 12 7 12 7z',
  feedback: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  errors: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01',
}
function icon(name) {
  const [svg, path] = ['svg', 'path'].map((t) => document.createElementNS('http://www.w3.org/2000/svg', t))
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  path.setAttribute('d', ICONS[name])
  svg.append(path)
  return svg
}

/** 同源转发到云函数，见 edge-functions/admin-console.js */
const API = '/admin-console'

/** 登录凭证只放在模块内的内存变量里，不写存储、不进 Cookie */
let session = ''

/** 只读请求断网时自动再试两次；登录与写操作不自动重发 */
const RETRY = new Set(['status', 'overview', 'users', 'user', 'diag', 'orders', 'codes', 'feedback', 'feedback_image', 'errors', 'passkeys'])
async function api(action, args = {}) {
  for (let left = RETRY.has(action) ? 2 : 0; ; left--) {
    try { return await request(action, args) } catch (e) {
      if (!e.offline || left <= 0) throw e
      await new Promise((ok) => { setTimeout(ok, 800) })
    }
  }
}

/** 不用 AbortSignal.timeout：手机上可能是旧内核 */
async function request(action, args) {
  // 原路退款要等微信 / 支付宝回复，比别的操作慢
  const wait = args.op === 'channel_refund' ? 30000 : 20000
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), wait)
  let res
  let json
  try {
    res = await fetch(API, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, session, ...args }),
      signal: ctl.signal,
    })
    json = await res.json()
  } catch {
    throw Object.assign(new Error('网络不通，请稍后重试'), { offline: true })
  } finally {
    clearTimeout(timer)
  }
  if (json.session) session = json.session
  if (res.status === 401 && json.stage) showStage(json.stage)
  // 5xx 可能是执行后才断的，与断网一样按「结果未知」处理
  if (!res.ok) throw Object.assign(new Error(json.error || '请求失败'), { offline: res.status >= 500 })
  return json
}

const time = (v) => (v ? new Date(v).toLocaleString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—')
/** 列表里用「几分钟前」，超过一周显示日期 */
const ago = (v) => {
  const m = Math.floor((Date.now() - new Date(v)) / 60000)
  return m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.floor(m / 60)} 小时前` : m < 10080 ? `${Math.floor(m / 1440)} 天前` : time(v)
}
const yuan = (cents) => `¥${(cents / 100).toFixed(2)}`
const num = (v) => Number(v || 0).toLocaleString('zh-CN')
const map = (dict) => (k) => dict[k] || k || '—'
const planName = map({ free: '免费', plus_monthly: 'PRO 月付', pro_quarterly: 'PRO 季付', plus_yearly: 'PRO 年付' })
const channelName = map({ wechat: '微信', alipay: '支付宝', redeem: '兑换码', manual: '手工' })
const statusName = map({ pending: '待支付', paid: '已支付', failed: '已关闭', refunded: '已退款' })
const sourceName = map({ order: '购买', redeem: '兑换码', manual: '人工开通', trial: '试用' })
const metricName = map({ 'ai.tokens.monthly': 'AI token', 'ai.requests.monthly': 'AI 请求', 'ai.requests': 'AI 请求（计数）', 'ai.chars': 'AI 字符' })
const actionName = map({
  admin_grant: '延长会员', admin_ban: '封禁', admin_unban: '解封', admin_mark_internal: '标为内部账号', admin_unmark_internal: '取消内部账号标记', admin_refund: '登记退款', admin_resolve: '标记异常收款已处理', admin_codes: '创建兑换码', admin_void: '作废兑换码', admin_reply: '回复反馈', admin_passkey_add: '绑定指纹设备', admin_passkey_remove: '移除指纹设备',
  admin_login: '登录线上后台', admin_device: '线上后台新设备验证', order_create: '创建订单', order_status: '订单状态变化',
  ban_set: '封禁生效', ban_lift: '封禁解除', share_on: '开启分享', share_off: '关闭分享', share_password_set: '修改分享密码',
})
const banText = (v) => (new Date(v) - Date.now() > 50 * 365 * 864e5 ? '长期封禁' : `封禁至 ${time(v)}`)
const line = (left, right) => h('span', { class: 'line' }, left, right)
const small = (...c) => h('span', { class: 'muted small' }, ...c)
/** 一行「名称 — 数值」；给了 onclick 就能点 */
const row = (name, value, onclick) => h(onclick ? 'button' : 'div', { class: 'row', ...(onclick && { type: 'button', onclick }) },
  h('span', {}, name), h('span', {}, value, onclick && h('span', { class: 'muted', 'aria-hidden': 'true' }, ' ›')))
/** 默认收起的次要内容 */
const fold = (title, ...c) => h('details', { class: 'fold' }, h('summary', {}, title), ...c)
const errorBox = (e) => h('p', { class: 'error', role: 'alert' }, e.message)

// ── 指纹 / 面容（通行密钥）──────────────────────────────
const canPasskey = Boolean(window.PublicKeyCredential && navigator.credentials)
/** 只是「这台设备绑过」的标记，决定默认显示哪种方式；不是凭证 */
const passkeyOn = {
  get: () => canPasskey && localStorage.getItem('passkey') === '1',
  set: (on) => { if (on) localStorage.setItem('passkey', '1'); else localStorage.removeItem('passkey') },
}
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))

/** 系统弹窗被取消、超时、没有可用密钥都是 NotAllowedError，浏览器不区分 */
async function askDevice(run) {
  try { return await run() } catch (e) {
    throw new Error(e.name === 'NotAllowedError' ? '没有完成指纹验证。可以重试，或改用动态码。'
      : e.name === 'InvalidStateError' ? '这台设备已经绑定过了' : '这台设备不支持指纹验证，请改用动态码。')
  }
}

async function signWithPasskey({ token, challenge, rpId }) {
  const c = await askDevice(() => navigator.credentials.get({
    publicKey: { challenge: fromB64(challenge), rpId, userVerification: 'required', timeout: 60000 } }))
  return { token, id: c.id, clientData: toB64(c.response.clientDataJSON), authData: toB64(c.response.authenticatorData), signature: toB64(c.response.signature) }
}

async function passkeyLogin() {
  const passkey = await signWithPasskey(await api('login-challenge'))
  const { stage: next } = await api('passkey-login', { passkey })
  passkeyOn.set(true)
  showStage(next)
}

// ── 登录 ────────────────────────────────────────────────
let stage = ''
/** 每次加载 / 切换登录状态递增，过期的回包直接丢弃 */
let generation = 0
/** 刚填过的邮箱，重新获取验证码时不用再打；只在内存里 */
let lastEmail = ''

function showStage(next) {
  if (stage === next) return
  stage = next
  const ok = next === 'ok'
  $('top').hidden = !ok
  $('nav').hidden = !ok
  if (ok) { guardBack(); load(); return }
  session = ''
  cache.clear()
  generation++
  for (const box of [$('op'), $('detail')]) {
    box.close()
    box.replaceChildren()
  }
  loginForm(next)
}

const CODE_INPUT = { class: 'code', inputmode: 'numeric', autocomplete: 'one-time-code', maxlength: 6, pattern: '[0-9]{6}' }
const FORMS = {
  email: { hint: '第一步：验证管理员邮箱', submit: '发送验证码', action: 'send', key: 'email', input: { type: 'email', autocomplete: 'email', placeholder: '邮箱' } },
  code: { hint: '如果邮箱正确，验证码已发出，10 分钟内有效', submit: '下一步', action: 'code', key: 'code', input: CODE_INPUT },
  totp: { hint: '第二步：输入验证器里的 6 位动态码', submit: '登录', action: 'totp', key: 'code', input: CODE_INPUT },
}

function loginForm(name) {
  const f = FORMS[name]
  const input = h('input', { ...f.input, required: true, 'aria-label': f.hint, value: name === 'email' ? lastEmail : null,
    oninput: () => { if (f.key === 'code' && /^\d{6}$/.test(input.value)) submit() } })
  const button = h('button', { class: 'primary', type: 'submit' }, f.submit)
  const failed = h('div')
  const submit = async () => {
    if (button.disabled) return
    button.disabled = true
    failed.replaceChildren()
    if (name === 'email') lastEmail = input.value.trim()
    try {
      showStage((await api(f.action, { [f.key]: input.value.trim() })).stage)
    } catch (err) {
      failed.replaceChildren(errorBox(err))
      if (f.key === 'code') input.value = ''
      button.disabled = false
    }
  }
  const onsubmit = (e) => { e.preventDefault(); submit() }
  const finger = canPasskey && name !== 'code' && h('button', { type: 'button', class: passkeyOn.get() ? 'primary finger' : 'plain', onclick: async () => {
    finger.disabled = true
    failed.replaceChildren()
    try { await passkeyLogin() } catch (err) { failed.replaceChildren(errorBox(err)) } finally { finger.disabled = false }
  } }, passkeyOn.get() ? '用指纹 / 面容登录' : '这台设备绑定过指纹？点这里登录')
  const first = passkeyOn.get() && finger
  $('main').replaceChildren(h('form', { class: 'login', onsubmit },
    $('top').querySelector('.logo').cloneNode(true), h('h1', {}, '与链后台'), first, first && h('p', { class: 'muted or' }, '或者'), h('p', { class: 'muted' }, f.hint), input, failed, button,
    !first && finger,
    name === 'code' && h('button', { type: 'button', class: 'plain', onclick: () => showStage('email') }, '重新获取验证码'),
    name === 'totp' && h('button', { type: 'button', class: 'plain', onclick: logout }, '重新验证邮箱')))
  if (!first) input.focus()
}

async function logout() {
  try { await api('logout') } catch (e) { alert(`退出失败：${e.message}`); return }
  state.items = null
  showStage('email')
}

// ── 返回键 ──────────────────────────────────────────────
/** 登录状态只在内存里，误按返回离开页面就得重新登录：先关弹层、再回概览，最后才离开 */
let closeOp = () => $('op').close()
let leaving = false
function guardBack() {
  if (!history.state?.guard) history.pushState({ guard: true }, '')
}
addEventListener('popstate', () => {
  if (stage !== 'ok' || history.state?.guard) return
  if ($('op').open) closeOp()
  else if ($('detail').open) $('detail').close()
  else if (state.page !== 'overview') go('overview')
  else {
    // 3 秒内再按才离开；期间不让刷新结果盖掉提示
    $('fresh').textContent = '再按一次返回键离开'
    leaving = true
    setTimeout(() => { leaving = false; if (stage === 'ok') { guardBack(); load({ quiet: true }) } }, 3000)
    return
  }
  guardBack()
})

// ── 页面 ────────────────────────────────────────────────
const state = { page: 'overview', items: null, more: false, q: '', filter: 'all' }

/** 看过的页面先显示旧内容再更新；只在内存里，退出即清空 */
const cache = new Map()
const cacheKey = () => (['users', 'orders'].includes(state.page) ? `${state.page}|${state.filter}|${state.q}` : state.page)

function go(page, { q = '', filter = 'all' } = {}) {
  Object.assign(state, { q, filter })
  state.page = page
  $('main').replaceChildren()
  scrollTo(0, 0)
  guardBack()
  load()
}

const codeState = map({ unused: '未使用', used: '已使用', void: '已作废', expired: '已过期' })
const canRefund = (o) => o.status === 'paid' && ['wechat', 'alipay'].includes(o.channel)

/** 收了钱却没法发货的原因（与 admin-core.ts 的 PAY_REASONS 对应） */
const payReason = map({ user_gone: '付款时账号已注销，需要退款', refunded: '退款后又付了一笔，需要退款', amount_mismatch: '实付金额与订单不符，请核对后退款', already_permanent: '已是永久会员，多付了一笔，需要退款' })
/** 对账每 10 分钟一次；超过 1 小时没跑完说明停了 */
const reconcileStopped = (d) => !d.reconcile_at || Date.now() - new Date(d.reconcile_at) > 3600e3

/** siblings：同一用户的全部订单，退款时用来提示还有哪些有效订单；waiting：这笔有没确认结果的原路退款 */
function orderCard(o, showUser, siblings = [], waiting = null) {
  // 待处理的卡片里有按钮，整张卡片就不能再是按钮
  const open = showUser && o.email && !o.unfulfilled
  return h(open ? 'button' : 'div', { class: 'box', ...(open && { type: 'button', onclick: () => openUser(o.uid) }) },
    line(h('span', { class: 'name' }, `${planName(o.plan_id)} ${yuan(o.amount_cents)}`),
      h('span', { class: `tag ${o.status === 'paid' ? 'good' : 'muted'}` }, statusName(o.status))),
    showUser && h('div', {}, o.email || (o.uid === 'unassigned' ? '没有人使用的兑换码' : '已注销或未知用户')),
    small(`${channelName(o.channel)}，${showUser ? ago(o.created_at) : time(o.created_at)}`, o.refunded_cents ? `，已退 ${yuan(o.refunded_cents)}` : ''),
    o.unfulfilled && h('div', { class: 'bad' }, payReason(o.unfulfilled.reason)),
    o.unfulfilled && small(`实付 ${o.unfulfilled.paid_cents == null ? '未知' : yuan(o.unfulfilled.paid_cents)}，${time(o.unfulfilled.at)}，渠道单号 ${o.unfulfilled.channel_order_id || '未知'}`),
    o.unfulfilled && h('div', { class: 'acts' }, h('button', { type: 'button', onclick: () => openOp('resolve', o) }, '标记已处理'),
      o.email && h('button', { type: 'button', onclick: () => openUser(o.uid) }, '看用户')),
    waiting && h('div', { class: 'bad' }, `${time(waiting.at)} 发起的 ${yuan(waiting.cents)} 原路退款还没有确认结果。再点一次「原路退款」来核对，不会重复退钱。`),
    !showUser && canRefund(o) && h('div', { class: 'acts' },
      h('button', { type: 'button', onclick: () => openOp('channel_refund', { ...o, siblings }) }, '原路退款'),
      h('button', { type: 'button', onclick: () => openOp('refund', { ...o, siblings }) }, '登记退款')))
}

/** 转化统计：访客走到哪一步流失（口径见迁移 20261224000001_funnel_stats.sql） */
const FUNNEL = [['visit', '访客来访'], ['first_save', '存下第一个书签'], ['login_prompt', '看到登录提醒'], ['auth_open', '打开登录框'],
  ['registered', '注册'], ['purchase_open', '打开购买页'], ['paid', '付费用户']]
function funnelBox(f) {
  if (!f || !f.since) return h('div', { class: 'box' }, small(f ? '还没有数据' : '暂时读不到'))
  return h('div', { class: 'box' },
    h('div', { class: 'grid3 muted small' }, h('span', {}, '走到这一步'), h('span', {}, '7 天'), h('span', {}, '30 天')),
    FUNNEL.map(([k, name]) => h('div', { class: 'grid3' }, h('span', {}, name), h('span', {}, num(f.d7[k])), h('span', {}, num(f.d30[k])))),
    small(`从 ${f.since} 开始统计；来访等按每台设备每天一次计，存书签只计第一次`))
}

/** AI 结果有没有被采纳（口径见迁移 20261225000005_funnel_ai_adoption.sql） */
const ADOPTION = [['organize', '整理未分类'], ['enrich', '补齐备注标签']].flatMap(([k, name]) =>
  [['plan', '出了方案'], ['apply', '应用'], ['undo', '撤销']].map(([step, label]) => [`${k}_${step}`, `${name}：${label}`]))
function adoptionBox(f) {
  if (f?.d7?.organize_plan == null) return h('div', { class: 'box' }, small('暂时读不到'))
  return h('div', { class: 'box' },
    h('div', { class: 'grid3 muted small' }, h('span', {}, '动作'), h('span', {}, '7 天'), h('span', {}, '30 天')),
    ADOPTION.map(([k, name]) => h('div', { class: 'grid3' }, h('span', {}, name), h('span', {}, num(f.d7[k])), h('span', {}, num(f.d30[k])))),
    small('每台设备每个动作每天计一次；应用远少于方案，说明结果不合用'))
}

/** 导入书签文件时带不带子文件夹（口径见迁移 20261229000010_funnel_import_folders.sql） */
const IMPORTS = [['import_file', '导入书签文件'], ['import_nested', '其中带子文件夹'], ['import_nested_tags', '子文件夹转成标签']]
function importBox(f) {
  if (f?.d7?.import_file == null) return h('div', { class: 'box' }, small('暂时读不到'))
  return h('div', { class: 'box' },
    h('div', { class: 'grid3 muted small' }, h('span', {}, '动作'), h('span', {}, '7 天'), h('span', {}, '30 天')),
    IMPORTS.map(([k, name]) => h('div', { class: 'grid3' }, h('span', {}, name), h('span', {}, num(f.d7[k])), h('span', {}, num(f.d30[k])))),
    small('每台设备每个动作每天计一次；带子文件夹的占多数时，再考虑做子分类'))
}

/** 按注册周看有多少人存下了自己的书签（不算初始示例；口径见迁移 20261225000004_admin_funnel_cohorts.sql） */
function cohortBox(f) {
  if (!f?.cohorts?.length) return h('div', { class: 'box' }, small(f?.cohorts ? '最近 6 周没有新注册' : '暂时读不到'))
  return h('div', { class: 'box' },
    h('div', { class: 'grid3 muted small' }, h('span', {}, '注册那周'), h('span', {}, '注册'), h('span', {}, '存过')),
    f.cohorts.map((c) => h('div', { class: 'grid3' }, h('span', {}, `${c.week.slice(5).replace('-', '/')} 起`), h('span', {}, num(c.registered)),
      h('span', {}, num(c.own_day1)))),
    small('存过 = 注册后 24 小时内存下至少 1 个，不算自带的示例书签；最近一天注册的人还没满 24 小时，数字会再涨'))
}

/** 登录用户有没有再回来（口径见迁移 20270102000001_last_seen_at.sql） */
function activeBox(a) {
  if (!a?.since) return h('div', { class: 'box' }, small(a ? '还没有数据' : '暂时读不到'))
  return h('div', {}, h('div', { class: 'rows' },
    row('近 7 天来过', `${num(a.d7)} 人`), row('近 30 天来过', `${num(a.d30)} 人`),
    row('注册 7 天后还回来', a.due ? `${num(a.back)} / ${num(a.due)}（${Math.round(a.back / a.due * 100)}%）` : '还没有注册满 7 天的人')),
  h('p', { class: 'muted small' }, `从 ${a.since} 开始记；没登录的访客不在内`))
}

/** 还没绑指纹时在概览顶部提醒一次，点「以后再说」后不再出现（底部仍可设置） */
function passkeyTip() {
  if (!canPasskey || passkeyOn.get() || localStorage.getItem('passkey-later')) return null
  const tip = h('div', { class: 'box tip' }, h('span', { class: 'name' }, '开启指纹 / 面容登录'),
    h('div', { class: 'muted' }, '以后登录和确认操作按一下就行，不用再输验证码。'),
    h('div', { class: 'acts' }, h('button', { type: 'button', class: 'strong', onclick: openPasskeys }, '现在设置'),
      h('button', { type: 'button', onclick: () => { localStorage.setItem('passkey-later', '1'); tip.remove() } }, '以后再说')))
  return tip
}

/** 反馈截图：滚到附近才取，取过的留在内存里；点一下放大，再点收回 */
const shots = new Map()
const bigShots = new Set()
const shotSeen = new IntersectionObserver((list) => {
  for (const { target, isIntersecting } of list) if (isIntersecting) { shotSeen.unobserve(target); target.loadShot() }
}, { rootMargin: '200px' })
function shot(id, n) {
  const key = `${id}:${n}`
  const el = h('button', { type: 'button', class: bigShots.has(key) ? 'shot big' : 'shot', 'aria-label': `截图 ${n}`, 'aria-expanded': String(bigShots.has(key)), onclick: () => {
    if (!shots.has(key)) { el.loadShot(); return }
    const big = el.classList.toggle('big')
    bigShots[big ? 'add' : 'delete'](key)
    el.setAttribute('aria-expanded', String(big))
  } }, '加载中')
  const show = () => el.replaceChildren(h('img', { src: shots.get(key), alt: `截图 ${n}` }))
  el.loadShot = async () => {
    el.textContent = '加载中'
    try {
      const { data } = await api('feedback_image', { q: id, offset: n })
      shots.set(key, `data:${data.mime};base64,${data.data}`)
      show()
    } catch (e) { el.textContent = `${e.message}，点这里重试` }
  }
  if (shots.has(key)) show()
  else shotSeen.observe(el)
  return el
}

const PAGES = {
  overview: { name: '概览', render: (d) => {
    const stat = (name, value, extra, to, opts) => h(to ? 'button' : 'div', { class: 'box', ...(to && { type: 'button', onclick: () => go(to, opts) }) },
      to ? line(h('span', {}, name), h('span', { class: 'muted', 'aria-hidden': 'true' }, '›')) : name, h('b', {}, value), small(extra))
    const warn = (text, act) => h('div', { class: 'box tip' }, h('span', { class: 'bad' }, text), act && h('div', { class: 'acts' }, act))
    return h('div', {}, passkeyTip(),
      d.unfulfilled > 0 && warn(`有 ${num(d.unfulfilled)} 笔收款需要处理`,
        h('button', { type: 'button', class: 'strong', onclick: () => go('orders', { filter: 'unfulfilled' }) }, '去处理')),
      d.uncertain > 0 && warn(`有 ${num(d.uncertain)} 笔订单一直查不到是否已付款，请到商户后台核对`),
      reconcileStopped(d) && warn(`自动对账没有在运行，最近一次：${d.reconcile_at ? time(d.reconcile_at) : '还没有'}`),
      h('div', { class: 'stats' },
      stat('注册用户', num(d.users), `7 天 +${num(d.new7)}，30 天 +${num(d.new30)}`, 'users'),
      stat('有效会员', num(d.pro), `${num(d.expiring)} 个 7 天内到期`, 'users', { filter: 'pro' }),
      stat('本月收入', yuan(d.income_month), `累计 ${yuan(d.income_total)}`, 'orders'),
      stat('24 小时报错', num(d.errors1), '点开看近 7 天', 'errors'),
    ), h('div', { class: 'rows' },
      row('7 天反馈', num(d.feedback7), () => go('feedback')),
      row('封禁中', num(d.banned), () => go('users', { filter: 'banned' })),
      row('用过云同步', `${num(d.sync_users)} 个账号`),
      row('本月 AI token', num(d.ai_tokens_month))),
    d.internal > 0 && h('p', { class: 'muted small' }, `以上人数、会员和 AI 用量已排除 ${num(d.internal)} 个内部账号；收入和报错包含全部账号。`),
    d.closed > 0 && h('p', { class: 'muted small' }, `另有 ${num(d.closed)} 个已注销账号的登录记录待删除，不算在用户里。 `, h('button', { type: 'button', onclick: () => go('users', { filter: 'closed' }) }, '查看')),
    h('h2', {}, '转化统计'), funnelBox(d.funnel),
    h('h2', {}, '注册后存下自己的书签'), cohortBox(d.funnel),
    h('h2', {}, '登录用户回访'), activeBox(d.active),
    h('h2', {}, 'AI 结果采纳'), adoptionBox(d.funnel),
    h('h2', {}, '导入书签文件'), importBox(d.funnel),
    h('button', { type: 'button', class: 'more plain', onclick: openPasskeys }, '指纹 / 面容设置'))
  } },
  users: { name: '用户', empty: '没有符合条件的用户', card: (u) => h('button', { class: 'box', type: 'button', onclick: () => openUser(u.uid) },
    line(h('span', { class: 'name' }, u.email || '无邮箱账号'), u.internal && h('span', { class: 'tag muted' }, '内部'), u.closed_at && h('span', { class: 'tag muted' }, '已注销'),
      u.banned_until ? h('span', { class: 'tag bad' }, '封禁中') : h('span', { class: `tag ${u.pro ? 'good' : 'muted'}` }, u.pro ? 'PRO' : '免费')),
    small(`${num(u.bookmarks)} 个书签，${ago(u.created_at)}注册`)) },
  orders: { name: '订单', empty: '没有订单',
    top: () => state.filter === 'unfulfilled' && h('button', { type: 'button', class: 'more create', onclick: () => go('orders') }, '只显示待处理的收款，点这里看全部订单'),
    card: (o) => orderCard(o, true) },
  codes: { name: '兑换码', empty: '还没有兑换码',
    top: () => h('button', { type: 'button', class: 'primary create', onclick: () => openOp('codes', {}) }, '创建兑换码'),
    card: (c) => h('div', { class: 'box' },
      line(h('span', { class: 'name' }, `尾号 ${c.tail}，${planName(c.plan_id)}`),
        h('span', { class: `tag ${c.state === 'unused' ? 'good' : 'muted'}` }, codeState(c.state))),
      c.note && h('div', {}, c.note),
      small(c.state === 'used' ? `${c.email || '已注销用户'} 于 ${time(c.paid_at)} 使用`
        : `${time(c.created_at)} 创建，${c.expires_at ? `${time(c.expires_at)} 到期` : '永久有效'}`),
      c.state === 'unused' && h('div', { class: 'acts' }, h('button', { type: 'button', onclick: () => openOp('void', c) }, '作废'))) },
  feedback: { name: '反馈', empty: '还没有反馈', card: (f) => h('div', { class: 'box' },
    h('div', { class: 'text' }, f.message),
    f.images?.length > 0 && h('div', { class: 'shots' }, f.images.map((n) => shot(f.id, n))),
    small(ago(f.created_at), f.contact ? `，联系方式：${f.contact}` : '', f.mail_sent ? '' : '，邮件未发出'),
    f.reply && h('div', { class: 'text reply' }, f.reply, h('div', {}, small(ago(f.replied_at), `回信，${f.read_at ? '对方已看' : '对方还没看'}`))),
    !f.uid && h('div', {}, small(`提交时没登录，${f.contact ? '只能用联系方式回复' : '也没留联系方式，没法回复'}`)),
    (f.uid || f.contact) && h('div', { class: 'acts' },
      f.uid && h('button', { type: 'button', onclick: () => openOp('reply', f) }, f.reply ? '修改回信' : '写回信'),
      f.contact && copyButton('复制联系方式', f.contact),
      (f.uid || /^\S+@\S+$/.test(f.contact)) && h('button', { type: 'button', onclick: () => go('users', { q: f.uid || f.contact }) }, '查这个用户'))) },
  errors: { name: '报错', empty: '近 7 天没有报错', card: (e) => h('div', { class: 'box' },
    line(h('span', { class: 'name clamp', onclick: (ev) => ev.currentTarget.classList.toggle('clamp') }, e.message), h('span', {}, `${num(e.times)} 次`)),
    small(`${e.component || '未知位置'}，最近 ${ago(e.last_at)}`)) },
}

/** quiet：自动刷新，失败时保留旧内容 */
async function load({ quiet = false, append = false } = {}) {
  // 首次加载还没回来就碰上自动刷新：接手的这次也要能显示失败，不能一直停在「加载中」
  if (!state.items) quiet = false
  const mine = ++generation
  const { page } = state
  const spec = PAGES[page]
  $('title').textContent = spec.name
  for (const b of $('nav').children) {
    if (b.dataset.page === page) b.setAttribute('aria-current', 'page')
    else b.removeAttribute('aria-current')
  }
  const key = cacheKey()
  const old = !quiet && !append && cache.get(key)
  if (old) {
    Object.assign(state, old)
    render(spec)
    $('fresh').textContent = '更新中…'
  } else if (!quiet && !append) {
    state.items = null
    put(spec, h('p', { class: 'empty' }, '加载中…'))
  }
  try {
    const args = page === 'users' ? { q: state.q, filter: state.filter } : page === 'orders' ? { filter: state.filter } : {}
    const r = await api(page, { ...args, offset: append ? state.items.length : 0 })
    if (mine !== generation || stage !== 'ok') return
    state.items = append ? [...state.items, ...r.data] : r.data
    state.more = r.more
    cache.set(key, { items: state.items, more: state.more })
    render(spec)
    if (!leaving) $('fresh').textContent = `${new Date().toLocaleTimeString('zh-CN')} 更新`
  } catch (e) {
    if (mine !== generation || stage !== 'ok') return
    $('fresh').textContent = '更新失败，点击重试'
    if (append) render(spec)
    else if (!quiet && !old) put(spec, errorBox(e), h('button', { type: 'button', class: 'more', onclick: () => load() }, '重试'))
  }
}

/** 顶部的搜索栏 / 按钮只建一次，更新时只换下面的内容，正在输入的字不会丢 */
function put(spec, ...content) {
  let box = $('results')
  if (!box) {
    box = h('div', { id: 'results' })
    $('main').replaceChildren(...[state.page === 'users' && searchBar(), spec.top?.(), box].filter(Boolean))
  }
  box.replaceChildren(...content.filter(Boolean))
}

function render(spec) {
  if (spec.render) { put(spec, spec.render(state.items)); return }
  const more = h('button', { type: 'button', class: 'more', onclick: () => { more.disabled = true; more.textContent = '加载中…'; load({ append: true }) } }, '加载更多')
  put(spec, state.items.length ? h('div', { class: 'list' }, state.items.map(spec.card)) : h('p', { class: 'empty' }, spec.empty), state.more && more)
}

function searchBar() {
  const input = h('input', { type: 'search', placeholder: '搜邮箱或用户 ID', 'aria-label': '搜索用户', enterkeyhint: 'search', maxlength: 120, value: state.q,
    // 点输入框里的 × 清空时直接恢复完整列表
    oninput: () => { if (!input.value && state.q) apply() } })
  const apply = () => { state.q = input.value.trim(); load() }
  const chips = [['all', '真实用户'], ['pro', '会员'], ['banned', '封禁'], ['internal', '内部'], ['closed', '已注销']].map(([v, t]) => h('button', { type: 'button', 'data-v': v, onclick: () => { state.filter = v; paint(); apply() } }, t))
  const paint = () => chips.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.v === state.filter)))
  paint()
  return h('form', { class: 'search', onsubmit: (e) => { e.preventDefault(); input.blur(); apply() } },
    h('div', { class: 'line' }, input, h('button', { type: 'submit' }, '搜索')), h('div', { class: 'chips', role: 'group', 'aria-label': '筛选' }, chips))
}

// ── 用户诊断 ────────────────────────────────────────────
const itemName = map({ bookmarks: '条书签', groups: '个分组', categories: '个分类' })
/** 快照里改了哪一项；只有项目名与条数，没有内容 */
const FIELDS = { title: '改名称', url: '改网址', icon: '换图标', notes: '改备注', account: '改账号密码', category: '换分类', parent: '改上下级', order: '调整排序', tags: '改标签', pin: '置顶或取消', members: '改组内书签', share: '改公开状态' }
function changeText(e) {
  const parts = Object.entries(e.fields || {}).sort((a, b) => b[1] - a[1])
  const what = parts.length === 1 ? `：${FIELDS[parts[0][0]] || '其他'}` : parts.length ? `：${parts.map(([k, n]) => `${FIELDS[k] || '其他'} ${num(n)}`).join('、')}` : ''
  return `改动 ${num(e.n)} ${itemName(e.item)}${what}${e.ai ? '（同一时间用过 AI，可能是 AI 改的）' : ''}`
}
/** 平均 2 秒内一条，手动加不了这么快 */
const inBulk = (e) => e.item === 'bookmarks' && e.n >= 20 && new Date(e.until) - new Date(e.at) < e.n * 2000
const EVENTS = {
  register: () => '注册',
  login: () => '最近一次登录',
  password: () => '设置或修改密码',
  add: (e) => `新增 ${num(e.n)} ${itemName(e.item)}${inBulk(e) ? '（一次存入，可能是导入或首次同步）' : ''}`,
  change: changeText,
  restore: (e) => `从回收站恢复 ${num(e.n)} ${itemName(e.item)}`,
  resync: (e) => `重新同步 ${num(e.n)} ${itemName(e.item)}，内容没变`,
  edit: (e) => `修改 ${num(e.n)} ${itemName(e.item)}（没有快照，不知道改了什么）`,
  trash: (e) => `把 ${num(e.n)} ${itemName(e.item)}移进回收站`,
  purge: (e) => `彻底删除 ${num(e.n)} ${itemName(e.item)}`,
  ai: (e) => (e.item === 'charges' ? `扣 AI 额度 ${num(e.n)} 次（一次提问扣 1 次）` : `向 AI 发出 ${num(e.n)} 个请求（一次提问可能发几个，不另外扣次）`),
  error: (e) => `报错${e.n > 1 ? ` ${num(e.n)} 次` : ''}`,
  order: (e) => `订单：${planName(e.note)}，${statusName(e.item)}`,
  feedback: () => '提交反馈',
}
const BAD_EVENTS = new Set(['trash', 'purge', 'error'])
const clock = (v) => new Date(v).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' })
const dayOf = (v) => new Date(v).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric' })

/** 按天分段的时间线，新的在前 */
function timeline(events) {
  const days = new Map()
  for (const e of events) {
    const k = dayOf(e.until)
    days.set(k, [...(days.get(k) || []), e])
  }
  return [...days].map(([day, list]) => h('section', { class: 'day' }, h('h3', {}, day), h('ul', {}, list.map((e) => {
    const from = dayOf(e.at) === day ? clock(e.at) : time(e.at)
    return h('li', {}, h('span', { class: 'when' }, clock(e.until)), h('div', {},
      h('span', { class: BAD_EVENTS.has(e.kind) ? 'bad' : e.kind === 'resync' ? 'muted' : '' }, EVENTS[e.kind]?.(e) || e.kind),
      from !== clock(e.until) && small(` 从 ${from} 开始`),
      (e.kind === 'error' || e.kind === 'feedback') && h('div', { class: 'muted small clamp', onclick: (ev) => ev.currentTarget.classList.toggle('clamp') }, e.note)))
  }))))
}

const SHOWN = 6
/** 用户详情的诊断部分；单独加载，失败时不影响下面的资料 */
async function loadDiag(uid, box) {
  box.replaceChildren(h('p', { class: 'muted small' }, '正在分析…'))
  let d
  try { d = (await api('diag', { q: uid })).data } catch (e) {
    box.replaceChildren(errorBox(e), h('button', { type: 'button', onclick: () => loadDiag(uid, box) }, '重新分析'))
    return
  }
  const list = h('div', { class: 'timeline' }, timeline(d.events.slice(0, SHOWN)))
  const all = d.events.length > SHOWN && h('button', { type: 'button', class: 'more', onclick: () => { list.replaceChildren(...timeline(d.events)); all.remove() } }, `查看全部 ${num(d.events.length)} 条`)
  const tile = (name, value, extra) => h('div', { class: 'tile' }, small(name), h('b', {}, value), small(extra))
  const rate = (n) => (d.live ? `${Math.round(n / d.live * 100)}%` : '—')
  box.replaceChildren(
    d.alerts.length ? h('ul', { class: 'alerts' }, d.alerts.map((a) => h('li', { class: a.level }, a.text)))
      : h('p', { class: 'alerts-ok' }, '没有发现异常'),
    h('div', { class: 'tiles' },
      tile('现有书签', num(d.live), `${num(d.categories)} 个分类`),
      tile('已删除', num(d.trashed + d.purged), `彻底删除 ${num(d.purged)}`),
      d.pro ? tile('AI', 'PRO', '不占试用') : tile('AI 试用剩余', num(Math.max(0, d.trial_limit - d.trial_used)), `共 ${num(d.trial_limit)} 次`),
      tile('有备注', rate(d.noted), `${num(d.noted)} 条`),
      tile('有标签', rate(d.tagged), `${num(d.tagged)} 条`),
      tile('近 7 天报错', num(d.errors7), '次')),
    ...(d.active?.since ? [h('h2', {}, '来访'), h('div', { class: 'rows' }, d.active.at && row('最后一次来', small(time(d.active.at), Date.now() - new Date(d.active.at) < 6048e5 && ['，', ago(d.active.at)])),
      row('近 30 天来过', small(d.active.last ? `${num(d.active.d30)} 天${d.active.at ? '' : `，最近 ${d.active.last}`}` : `${d.active.since} 起没来过`)))] : []),
    // 只有大致的设备与浏览器名，来自登录记录；仅供排查故障
    ...(d.devices ? [h('h2', {}, '登录过的设备'), d.devices.length
      ? h('div', { class: 'rows' }, d.devices.map((x) => row(x.name, small(`最近登录 ${ago(x.at)}`))))
      : h('p', { class: 'muted small' }, '没有查到，可能登录已过期')] : []),
    h('h2', {}, '时间线'), list, ...(all ? [all] : []),
    h('p', { class: 'muted small' }, `由现存数据推算，不是完整的操作记录。扣次明细只保留约一天${d.total_events > d.events.length ? `；只列出最近 ${d.events.length} 条` : ''}。`))
}

let currentUser = ''
async function openUser(uid) {
  const box = $('detail')
  currentUser = uid
  const head = (t) => h('div', { class: 'line bar' }, h('h1', {}, t), h('button', { type: 'button', onclick: () => box.close() }, '关闭'))
  box.replaceChildren(head('用户'), h('p', { class: 'empty' }, '加载中…'))
  if (!box.open) box.showModal()
  let u
  try { u = (await api('user', { q: uid })).data } catch (e) {
    if (currentUser === uid && box.open) box.replaceChildren(head('用户'), errorBox(e))
    return
  }
  if (currentUser !== uid || !box.open) return
  const e = u.ent
  const act = (name, label) => h('button', { type: 'button', onclick: () => openOp(name, u) }, label)
  const auditCard = (a) => row(h('span', {}, actionName(a.action), a.note && h('div', { class: 'muted small' }, a.note)), small(ago(a.created_at)))
  const diag = h('div', {}, u.closed_at && h('p', { class: 'muted' }, `这个账号已于 ${time(u.closed_at)} 注销，书签等数据已清空，只剩登录记录。核对后到云开发控制台的用户管理里删除。`),
    u.closed_at && u.banned_until && h('p', { class: 'bad' }, '注意：账号还在封禁中，删除后对方可以用同一邮箱重新注册，等于提前解封。'))
  box.replaceChildren(head(u.email || '无邮箱账号'),
    h('p', { class: 'sub' }, h('span', { class: `tag ${e?.pro ? 'good' : 'muted'}` }, !e ? '免费' : e.pro ? `${planName(e.plan_id)}，${e.expires_at ? `${time(e.expires_at)} 到期` : '永久'}` : '会员已失效'),
      u.internal && h('span', { class: 'tag muted' }, '内部账号'), u.closed_at && h('span', { class: 'tag muted' }, '已注销'), u.banned_until && h('span', { class: 'tag bad' }, banText(u.banned_until)), h('span', { class: 'muted' }, `${ago(u.created_at)}注册`)),
    diag,
    h('h2', {}, '操作'),
    h('div', { class: 'acts' }, !u.closed_at && !(e?.pro && !e.expires_at) && act('grant', '延长会员'), u.email && copyButton('复制邮箱', u.email),
      u.banned_until ? act('unban', '解除封禁') : !u.closed_at && act('ban', '封禁'),
      u.closed_at ? null : u.internal ? act('unmark_internal', '取消内部标记') : act('mark_internal', '标为内部账号')),
    h('div', { class: 'folds' },
      fold(`订单（${u.orders.length}）${u.refunds?.length ? '，有退款待确认' : ''}`, u.orders.length ? h('div', { class: 'list' }, u.orders.map((o) => orderCard(o, false, u.orders, u.refunds?.find((r) => r.order_id === o.id)))) : h('p', { class: 'muted' }, '没有订单')),
      fold(`账号与后台记录（${u.audit.length}）`, u.audit.length ? h('div', { class: 'rows' }, u.audit.map(auditCard)) : h('p', { class: 'muted' }, '没有记录')),
      fold('账号资料', h('div', { class: 'rows' },
        row('注册时间', time(u.created_at)),
        e && row('会员来源', sourceName(e.source)),
        e && row('会员到期', e.expires_at ? time(e.expires_at) : '永久'),
        row('分组 / 公开分享', `${num(u.groups)} / ${num(u.public_groups)}`),
        u.usage.map((x) => row(`本月 ${metricName(x.metric)}`, num(x.amount))),
        row('用户 ID', h('span', { class: 'small' }, u.uid))),
      h('div', { class: 'acts' }, copyButton('复制用户 ID', u.uid), u.banned_until && act('ban', '修改封禁时长')))))
  box.scrollTop = 0
  if (!u.closed_at) loadDiag(uid, diag)
}

// ── 操作：填写 → 核对并输动态码 → 结果 ───────────────────
const dayChoices = (list) => list.map((d) => [d, `${d} 天`])
const who = (u) => u.email || `用户 ${u.uid}`

/** 一组单选按钮；custom 允许自己填天数 */
function choice(label, options, { value = options[0][0], custom } = {}) {
  let picked = value
  const other = custom && h('input', { type: 'number', inputmode: 'numeric', min: 1, max: custom, placeholder: `自定义，最多 ${custom} 天`, 'aria-label': `${label}（自定义天数）`,
    oninput: () => { picked = other.value === '' ? value : Number(other.value); paint() } })
  const buttons = options.map(([v, t]) => h('button', { type: 'button', onclick: () => { picked = v; if (other) other.value = ''; paint() } }, t))
  const paint = () => buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i][0] === picked)))
  paint()
  return {
    el: h('div', { class: 'field', role: 'group', 'aria-label': label }, h('span', { class: 'muted' }, label), h('div', { class: 'chips' }, buttons), other),
    get: () => {
      if (custom && picked !== null && !(Number.isInteger(picked) && picked >= 1 && picked <= custom)) throw new Error(`${label}必须是 1～${custom} 的整数`)
      return picked
    },
  }
}

function field(label, props) {
  const input = h('input', props)
  return { el: h('label', { class: 'field' }, h('span', { class: 'muted' }, label), input), get: () => input.value.trim() }
}

/** 原因 / 用途：点一下常用的就填好，也可以自己写 */
function noteField(label, common) {
  const f = field(label, { maxlength: 200, autocomplete: 'off', placeholder: '点下面的常用项，或自己写' })
  const input = f.el.querySelector('input')
  return { get: f.get, el: h('div', { class: 'field' }, f.el, h('div', { class: 'chips' }, common.map((t) => h('button', { type: 'button', onclick: () => { input.value = t } }, t)))) }
}

const PLANS = ['plus_monthly', 'pro_quarterly', 'plus_yearly'].map((k) => [k, planName(k)])

/** 全额退款对会员的影响；部分退款不动会员 */
const refundEffect = (d) => d.downgraded ? '，会员已终止'
  : d.deducted_days ? `，已扣 ${d.deducted_days} 天，会员到期时间：${time(d.expires_at)}`
    : d.full_refund ? '，这笔订单没有可扣的时长，会员不变' : ''

// 全额退款只扣这笔订单的天数（docs/BILLING_OPS.md §6.5），列出其他订单方便核对
const otherOrders = (o) => {
  const others = o.siblings.filter((x) => x.id !== o.id && x.status === 'paid')
  return others.length > 0 && `该用户还有 ${others.length} 笔已支付或已兑换的订单：${others.map((x) => `${planName(x.plan_id)}（${channelName(x.channel)}，${time(x.paid_at || x.created_at)}）`).join('、')}。全额退款只扣这一笔的天数，其他订单和人工延长的时长会保留。`
}

/** 多行文字 */
function area(label, value, max) {
  const input = h('textarea', { rows: 7, maxlength: max })
  input.value = value
  return { el: h('label', { class: 'field' }, h('span', { class: 'muted' }, label), input), get: () => input.value.trim() }
}

/** fields：要填的项；args：提交内容；say：核对页的一句话；done：成功后的说明 */
const OPS = {
  reply: { title: '回复反馈', submit: '确认发送',
    hint: '对方会在与链的「消息与反馈」里看到，不发邮件。对方不能在这里回复你，需要继续沟通时会再提交一次反馈。',
    fields: (f) => ({ reply: area('回信（最多 1000 字）', f.reply || '', 1000) }),
    args: (f, v) => { if (!v.reply) throw new Error('请填写回信内容'); return { feedbackId: f.id, reply: v.reply } },
    say: (f, v) => `发给 ${f.email || f.uid}：\n${v.reply}`,
    done: () => '已发送，对方下次打开与链时会看到' },
  grant: { title: '延长会员', submit: '确认延长', notes: ['补偿', '活动赠送', '感谢反馈'],
    fields: () => ({ days: choice('延长多久', dayChoices([7, 30, 90, 365]), { value: 30, custom: 366 }) }),
    args: (u, v) => ({ uid: u.uid, days: v.days }),
    say: (u, v) => `给 ${who(u)} 延长 ${v.days} 天会员`,
    done: (r) => `已延长，会员到期时间：${time(r.detail.expires_at)}` },
  ban: { title: '封禁', submit: '确认封禁', danger: true, notes: ['违规内容', '恶意刷量', '滥用分享'],
    hint: '封禁后不能使用 AI、购买或兑换会员，也不能开启分享，但仍可登录和导出自己的数据；已公开的分享不会自动关闭。',
    fields: () => ({ days: choice('封禁多久', [...dayChoices([7, 30, 365]), [null, '长期']]) }),
    args: (u, v) => ({ uid: u.uid, days: v.days }),
    say: (u, v) => (v.days === null ? `长期封禁 ${who(u)}` : `封禁 ${who(u)} ${v.days} 天`),
    done: (r) => `已${banText(r.detail.banned_until)}` },
  unban: { title: '解除封禁', submit: '确认解除', notes: ['误封', '申诉通过'], fields: () => ({}),
    args: (u) => ({ uid: u.uid }), say: (u) => `解除对 ${who(u)} 的封禁`, done: () => '已解除封禁' },
  mark_internal: { title: '标为内部账号', submit: '确认标记', notes: ['我自己的账号', '测试账号'], fields: () => ({}),
    hint: '只影响后台统计：人数、会员和 AI 用量不再算这个账号，用户列表默认也不显示。账号本身的功能和会员都不变。',
    args: (u) => ({ uid: u.uid }), say: (u) => `把 ${who(u)} 标为内部账号`, done: () => '已标记，统计里不再算这个账号' },
  unmark_internal: { title: '取消内部标记', submit: '确认取消', notes: ['标错了', '改为正常使用'], fields: () => ({}),
    args: (u) => ({ uid: u.uid }), say: (u) => `取消 ${who(u)} 的内部账号标记，重新计入统计`, done: () => '已取消，重新计入统计' },
  channel_refund: { title: '原路退款', submit: '确认退款', danger: true, notes: ['用户申请退款', '重复付款', '测试订单'], warn: otherOrders,
    hint: '确认后会真的退钱，不能撤回：订单剩余的全部金额退回原付款账户，并扣掉这笔的天数，扣完时会员立即终止。原因可能会显示给付款人。24 小时最多 5 笔、合计 300 元。',
    fields: () => ({}),
    args: (o) => ({ orderId: o.id, cents: o.amount_cents - o.refunded_cents }),
    say: (o, v, a) => `把 ${yuan(a.cents)} 原路退回给付款人（${planName(o.plan_id)}，${channelName(o.channel)}），会扣掉这笔的天数`,
    done: (r) => `渠道已受理，退回 ${yuan(r.detail.cents)}，一般几分钟到账，最慢 1～3 个工作日${refundEffect(r.detail)}` },
  refund: { title: '登记退款', submit: '确认登记', danger: true, notes: ['用户申请退款', '重复付款'],
    warn: otherOrders,
    hint: '这里只记账，不会打款。请先在微信或支付宝商户后台完成退款。全额退款会扣掉这笔订单的天数，扣完没有剩余时会员立即终止。',
    fields: (o) => ({ money: field('退款金额（元）', { inputmode: 'decimal', autocomplete: 'off', value: ((o.amount_cents - o.refunded_cents) / 100).toFixed(2) }) }),
    args: (o, v) => {
      const left = o.amount_cents - o.refunded_cents
      const cents = /^\d{1,7}(\.\d{1,2})?$/.test(v.money) ? Math.round(Number(v.money) * 100) : 0
      if (cents < 1 || cents > left) throw new Error(`退款金额必须在 0.01～${(left / 100).toFixed(2)} 元之间`)
      return { orderId: o.id, cents }
    },
    say: (o, v, a) => `登记退款 ${yuan(a.cents)}（${planName(o.plan_id)}，${channelName(o.channel)}${a.cents === o.amount_cents - o.refunded_cents ? '，全额，会扣掉这笔的天数' : ''}）`,
    done: (r) => `已登记退款 ${yuan(r.detail.cents)}${refundEffect(r.detail)}` },
  resolve: { title: '标记已处理', submit: '确认标记', notes: ['已在商户后台退款', '已核对，无需退款'],
    hint: '这里只做标记，不会退款。请先在微信或支付宝商户后台处理完。订单状态和会员都不变。',
    fields: () => ({}), args: (o) => ({ orderId: o.id }),
    say: (o) => `把这笔 ${planName(o.plan_id)} 的收款标记为已处理，以后不再提醒`, done: () => '已标记' },
  codes: { title: '创建兑换码', submit: '确认创建', note: '用途', notes: ['送朋友', '活动赠送', '补偿', '测试'],
    fields: () => ({ plan: choice('套餐', PLANS), count: choice('数量', [1, 3, 5, 10].map((n) => [n, `${n} 个`])), days: choice('多久内有效', dayChoices([7, 30, 90, 365]), { value: 30 }) }),
    args: (_, v) => v,
    say: (_, v) => `创建 ${v.count} 个 ${planName(v.plan)} 兑换码，${v.days} 天内有效`,
    done: (r) => `已创建 ${r.codes.length} 个，${time(r.detail.expires_at)} 到期。完整的码只在这里显示一次，请现在保存。` },
  void: { title: '作废兑换码', submit: '确认作废', danger: true, notes: ['不再需要', '发错了'], fields: () => ({}),
    args: (c) => ({ orderId: c.id }), say: (c) => `作废尾号 ${c.tail} 的 ${planName(c.plan_id)} 兑换码，作废后不能恢复`, done: () => '已作废' },
}

/** 绑定 / 移除指纹设备 */
async function openPasskeys() {
  const box = $('op')
  box.oncancel = null
  closeOp = () => box.close()
  const show = (...c) => { box.replaceChildren(h('div', { class: 'line' }, h('h1', {}, '指纹 / 面容'), h('button', { type: 'button', onclick: () => box.close() }, '关闭')), ...c.filter(Boolean)); box.scrollTop = 0 }
  show(h('p', { class: 'empty' }, '加载中…'))
  if (!box.open) box.showModal()
  let list
  let rpId
  try { ({ data: list, rpId } = await api('passkeys')) } catch (e) { if (box.open) show(errorBox(e)); return }
  if (!box.open) return

  const failed = h('div')
  const remove = async (k) => {
    if (!confirm(`移除「${k.name}」？移除后那台设备要用动态码登录。`)) return
    try { await api('passkey-remove', { id: k.id }); if (list.length === 1) passkeyOn.set(false); openPasskeys() } catch (e) { failed.replaceChildren(errorBox(e)) }
  }
  const code = h('input', { ...CODE_INPUT, required: true, 'aria-label': '动态码' })
  const name = field('给这台设备起个名字', { maxlength: 40, autocomplete: 'off', value: /iPhone|iPad/.exec(navigator.userAgent)?.[0] || (/Android/.test(navigator.userAgent) ? '安卓手机' : '电脑') })
  const button = h('button', { class: 'primary', type: 'submit' }, '绑定这台设备')
  // 动态码输错时保留已生成的密钥，重试不用再按一次指纹
  let made = null
  const onsubmit = async (e) => {
    e.preventDefault()
    if (button.disabled) return
    button.disabled = true
    failed.replaceChildren()
    try {
      made ||= await askDevice(async () => {
        const c = await navigator.credentials.create({ publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          rp: { id: rpId, name: '与链后台' },
          user: { id: new TextEncoder().encode('ulink-admin'), name: 'admin', displayName: '与链管理员' },
          pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
          authenticatorSelection: { authenticatorAttachment: 'platform', residentKey: 'required', userVerification: 'required' },
          excludeCredentials: list.map((k) => ({ type: 'public-key', id: fromB64(k.id) })),
          timeout: 60000,
        } })
        return { id: c.id, key: toB64(c.response.getPublicKey()) }
      })
      await api('passkey-add', { ...made, name: name.get(), code: code.value.trim() })
      passkeyOn.set(true)
      load({ quiet: true })
      show(h('p', { class: 'good say', role: 'status' }, '已绑定。以后登录和确认操作按一下指纹就行。'), h('button', { type: 'button', class: 'primary', onclick: () => box.close() }, '完成'))
    } catch (err) {
      failed.replaceChildren(errorBox(err))
      if (made) code.value = ''
      button.disabled = false
    }
  }
  show(
    list.length > 0 && h('div', { class: 'list' }, list.map((k) => h('div', { class: 'box' },
      line(h('span', { class: 'name' }, k.name), h('button', { type: 'button', onclick: () => remove(k) }, '移除')),
      small(`${time(k.created_at)} 绑定，${k.last_used_at ? `最近使用 ${time(k.last_used_at)}` : '还没用过'}`)))),
    canPasskey ? h('form', { class: 'confirm', onsubmit },
      h('p', { class: 'muted' }, '绑定后，登录和确认操作都可以按指纹或刷脸。指纹和面容只留在手机里，不会上传。'),
      name.el, h('p', {}, '打开验证器，输入 6 位动态码。刚才登录用过的那个不行，要等它换成下一个。'), code, failed, button)
      : h('div', {}, h('p', { class: 'muted' }, '这个浏览器不支持指纹验证，请换系统浏览器或 Chrome 打开。'), failed))
}

const newOpId = () => [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, '0')).join('')

async function copyText(value, button) {
  try { await navigator.clipboard.writeText(value); button.textContent = '已复制'; return true } catch { button.textContent = '复制失败，请长按选择'; return false }
}

/** 复制后短暂显示「已复制」再变回原来的字 */
function copyButton(label, value) {
  const b = h('button', { type: 'button', onclick: async () => { await copyText(value, b); setTimeout(() => { b.textContent = label }, 1500) } }, label)
  return b
}

function openOp(name, target) {
  const spec = OPS[name]
  const box = $('op')
  let busy = false
  // 兑换码只显示一次，没复制就关要先问
  let unsaved = false
  const close = () => {
    if (busy || (unsaved && !window.confirm('兑换码还没有复制，关掉后就看不到了。确定关闭？'))) return
    box.close()
  }
  closeOp = close
  // 提交途中按返回键 / Esc 不关闭，免得看不到结果
  box.oncancel = (e) => { e.preventDefault(); close() }
  const show = (...c) => { box.replaceChildren(h('div', { class: 'line' }, h('h1', {}, spec.title), h('button', { type: 'button', onclick: close }, '关闭')), ...c.filter(Boolean)); box.scrollTop = 0 }

  const fields = spec.fields(target)
  // 没有常用原因的操作（回信）不用另填原因
  const note = spec.notes && noteField(spec.note || '原因', spec.notes)
  const failed = h('div')
  const next = (e) => {
    e.preventDefault()
    try {
      const v = Object.fromEntries(Object.entries(fields).map(([k, f]) => [k, f.get()]))
      const args = { ...spec.args(target, v), ...(note && { note: note.get() }) }
      if (note && !args.note) throw new Error(`请填写${spec.note || '原因'}`)
      failed.replaceChildren()
      confirm(args, spec.say(target, v, args))
    } catch (err) { failed.replaceChildren(errorBox(err)) }
  }
  const form = h('form', { onsubmit: next, oninput: () => failed.replaceChildren(), novalidate: true }, spec.hint && h('p', { class: 'muted' }, spec.hint),
    spec.warn?.(target) && h('p', { class: 'error', role: 'note' }, spec.warn(target)),
    Object.values(fields).map((f) => f.el), note && note.el, failed, h('button', { class: 'primary', type: 'submit' }, '下一步'))

  function confirm(args, sentence) {
    const opId = newOpId()
    let finger = passkeyOn.get()
    // 上次提交没收到结果：先只查结果，查不到再重新确认
    let unknown = false
    const code = h('input', { ...CODE_INPUT, 'aria-label': '动态码' })
    const error = h('div')
    const submit = h('button', { type: 'submit', class: spec.danger ? 'primary danger' : 'primary' }, spec.submit)
    const back = h('button', { type: 'button', class: 'plain wide', onclick: () => show(form) }, '返回修改')
    const submitOnce = async () => {
      const body = { op: name, opId, args }
      if (unknown) {
        try { return await api('write', body) } catch (e) { if (e.offline) throw e }
        unknown = false
      }
      if (finger) return api('write', { ...body, passkey: await signWithPasskey(await api('write-challenge', body)) })
      return api('write', { ...body, code: code.value.trim() })
    }
    const onsubmit = async (e) => {
      e.preventDefault()
      if (busy) return
      busy = submit.disabled = back.disabled = true
      error.replaceChildren()
      try {
        const { data } = await submitOnce()
        // 没有明确的成功结果就不能显示「已完成」
        if (data?.ok !== true) throw new Error('服务器没有确认执行成功，请刷新列表核对')
        busy = false
        finish(data)
      } catch (err) {
        busy = submit.disabled = false
        if (stage !== 'ok') return
        // 结果未知时不允许改内容：同一编号重试不会重复执行，改了就是另一次操作
        if (err.offline) unknown = true
        if (err.offline) err.message = '没有收到结果，可能已经执行。请直接再点一次确认来核对，不会重复执行。'
        else { back.disabled = false; code.value = '' }
        error.replaceChildren(errorBox(err))
      }
    }
    const byCode = h('div', { hidden: finger }, h('p', {}, '输入验证器里的动态码来确认。刚登录或刚操作过的话，请等下一个码。'), code)
    const swap = h('button', { type: 'button', class: 'plain wide', hidden: !finger, onclick: () => { finger = false; byCode.hidden = false; swap.hidden = true; submit.textContent = spec.submit; code.focus() } }, '改用动态码')
    if (finger) submit.textContent = `按指纹 / 刷脸，${spec.submit}`
    show(h('form', { class: 'confirm', onsubmit }, h('p', { class: 'say' }, sentence),
      note && h('p', { class: 'muted' }, `${spec.note || '原因'}：${args.note}`), byCode, error, submit, swap, back))
    if (!finger) code.focus()
  }

  function finish(r) {
    unsaved = Boolean(r.codes)
    const text = r.codes?.join('\n')
    const all = r.codes && h('button', { type: 'button', class: 'primary', onclick: async () => { if (await copyText(text, all)) unsaved = false } }, r.codes.length > 1 ? '复制全部' : '复制')
    // 取消分享会抛错，此时仍算没保存
    const share = r.codes && navigator.share && h('button', { type: 'button', class: 'wide', onclick: async () => { try { await navigator.share({ text }); unsaved = false } catch { /* 用户取消 */ } } }, '分享到微信等应用')
    show(h('p', { class: 'good say', role: 'status' }, spec.done(r)),
      r.codes && h('div', { class: 'codes' }, r.codes.map((c) => h('code', {}, c))),
      all, share, h('button', { type: 'button', class: all ? 'plain wide' : 'primary', onclick: close }, '完成'))
    cache.clear()
    load({ quiet: true })
    if ($('detail').open && currentUser) openUser(currentUser)
  }

  show(form)
  if (!box.open) box.showModal()
}

// ── 启动 ────────────────────────────────────────────────
for (const [key, { name }] of Object.entries(PAGES)) {
  $('nav').append(h('button', { type: 'button', 'data-page': key, onclick: () => go(key) }, icon(key), h('span', {}, name)))
}
$('logout').addEventListener('click', logout)
$('fresh').addEventListener('click', () => load({ quiet: true }))

/** 自动刷新：页面在前台、没翻页、没在输入时才刷，避免打断操作 */
function autoRefresh() {
  const typing = document.activeElement?.matches('input, select')
  const paged = Array.isArray(state.items) && state.items.length > 50
  if (stage === 'ok' && !document.hidden && !typing && !paged && !$('detail').open && !$('op').open) load({ quiet: true })
}
setInterval(autoRefresh, REFRESH_MS)
document.addEventListener('visibilitychange', autoRefresh)

async function start() {
  try { showStage((await api('status')).stage) } catch (e) {
    $('main').replaceChildren(h('div', { class: 'login' }, errorBox(e), h('button', { type: 'button', class: 'primary', onclick: start }, '重试')))
  }
}
start()
