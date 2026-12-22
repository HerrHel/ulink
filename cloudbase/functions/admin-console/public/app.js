/** 手机只读后台前端（原生 JS）。数据只经 textContent 落到页面，用户提交的内容不会被当成 HTML。 */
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

/** 登录凭证只放在模块内的内存变量里：与主站同域，写进存储或 Cookie 就会被主站脚本读到 / 带上 */
let session = ''

/** 不用 AbortSignal.timeout：手机上可能是旧内核 */
async function api(action, args = {}) {
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), 20000)
  let res
  let json
  try {
    res = await fetch(location.pathname, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action, session, ...args }),
      signal: ctl.signal,
    })
    json = await res.json()
  } catch {
    throw new Error('网络不通，请稍后重试')
  } finally {
    clearTimeout(timer)
  }
  if (json.session) session = json.session
  if (res.status === 401 && json.stage) showStage(json.stage)
  if (!res.ok) throw new Error(json.error || '请求失败')
  return json
}

const time = (v) => (v ? new Date(v).toLocaleString('zh-CN', { year: 'numeric', month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '—')
const yuan = (cents) => `¥${(cents / 100).toFixed(2)}`
const num = (v) => Number(v || 0).toLocaleString('zh-CN')
const map = (dict) => (k) => dict[k] || k || '—'
const planName = map({ free: '免费', plus_monthly: 'PRO 月付', pro_quarterly: 'PRO 季付', plus_yearly: 'PRO 年付' })
const channelName = map({ wechat: '微信', alipay: '支付宝', redeem: '兑换码', manual: '手工' })
const statusName = map({ pending: '待支付', paid: '已支付', failed: '已关闭', refunded: '已退款' })
const sourceName = map({ order: '购买', redeem: '兑换码', manual: '人工开通', trial: '试用' })
const metricName = map({ 'ai.tokens.monthly': 'AI token', 'ai.requests.monthly': 'AI 请求', 'ai.requests': 'AI 请求（计数）', 'ai.chars': 'AI 字符' })
const actionName = map({
  admin_grant: '延长会员', admin_ban: '封禁', admin_unban: '解封', admin_refund: '登记退款',
  admin_login: '登录线上后台', admin_device: '线上后台新设备验证', order_create: '创建订单', order_status: '订单状态变化',
  ban_set: '封禁生效', ban_lift: '封禁解除', share_on: '开启分享', share_off: '关闭分享', share_password_set: '修改分享密码',
})
const banText = (v) => (new Date(v) - Date.now() > 50 * 365 * 864e5 ? '长期封禁' : `封禁至 ${time(v)}`)
const line = (left, right) => h('span', { class: 'line' }, left, right)
const small = (...c) => h('span', { class: 'muted small' }, ...c)
const errorBox = (e) => h('p', { class: 'error', role: 'alert' }, e.message)

// ── 登录 ────────────────────────────────────────────────
let stage = ''
/** 每次加载 / 切换登录状态递增，过期的回包直接丢弃 */
let generation = 0

function showStage(next) {
  if (stage === next) return
  stage = next
  const ok = next === 'ok'
  $('top').hidden = !ok
  $('nav').hidden = !ok
  if (ok) { load(); return }
  session = ''
  generation++
  $('detail').close()
  $('detail').replaceChildren()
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
  const input = h('input', { ...f.input, required: true, 'aria-label': f.hint })
  const button = h('button', { class: 'primary', type: 'submit' }, f.submit)
  const failed = h('div')
  const onsubmit = async (e) => {
    e.preventDefault()
    if (button.disabled) return
    button.disabled = true
    failed.replaceChildren()
    try {
      showStage((await api(f.action, { [f.key]: input.value.trim() })).stage)
    } catch (err) {
      failed.replaceChildren(errorBox(err))
      if (f.key === 'code') input.value = ''
      button.disabled = false
    }
  }
  $('main').replaceChildren(h('form', { class: 'login', onsubmit },
    h('h1', {}, '与链后台'), h('p', { class: 'muted' }, f.hint), input, failed, button,
    name === 'code' && h('button', { type: 'button', class: 'plain', onclick: () => showStage('email') }, '重新获取验证码'),
    name === 'totp' && h('button', { type: 'button', class: 'plain', onclick: logout }, '重新验证邮箱')))
  input.focus()
}

async function logout() {
  try { await api('logout') } catch (e) { alert(`退出失败：${e.message}`); return }
  state.items = null
  showStage('email')
}

// ── 页面 ────────────────────────────────────────────────
const state = { page: 'overview', items: null, more: false, q: '', filter: 'all' }

function orderCard(o, showUser) {
  const open = showUser && o.email
  return h(open ? 'button' : 'div', { class: 'box', ...(open && { type: 'button', onclick: () => openUser(o.uid) }) },
    line(h('span', { class: 'name' }, `${planName(o.plan_id)} ${yuan(o.amount_cents)}`),
      h('span', { class: o.status === 'paid' ? 'good' : 'muted' }, statusName(o.status))),
    showUser && h('div', {}, o.email || '已注销或未知用户'),
    small(`${channelName(o.channel)}，${time(o.created_at)}`, o.refunded_cents ? `，已退 ${yuan(o.refunded_cents)}` : ''))
}

const PAGES = {
  overview: { name: '概览', render: (d) => {
    const stat = (name, value, extra) => h('div', { class: 'box' }, name, h('b', {}, value), small(extra))
    return h('div', { class: 'stats' },
      stat('注册用户', num(d.users), `7 天 +${num(d.new7)}，30 天 +${num(d.new30)}`),
      stat('有效会员', num(d.pro), `${num(d.expiring)} 个 7 天内到期`),
      stat('本月收入', yuan(d.income_month), `累计 ${yuan(d.income_total)}`),
      stat('24 小时报错', num(d.errors1), ''),
      stat('7 天反馈', num(d.feedback7), ''),
      stat('用过云同步', num(d.sync_users), '个账号'),
      stat('本月 AI token', num(d.ai_tokens_month), ''),
      stat('封禁中', num(d.banned), ''))
  } },
  users: { name: '用户', empty: '没有符合条件的用户', card: (u) => h('button', { class: 'box', type: 'button', onclick: () => openUser(u.uid) },
    line(h('span', { class: 'name' }, u.email || '无邮箱账号'),
      u.banned_until ? h('span', { class: 'bad' }, '封禁中') : h('span', { class: u.pro ? 'good' : 'muted' }, u.pro ? 'PRO' : '免费')),
    small(`${num(u.bookmarks)} 个书签，${time(u.created_at)} 注册`)) },
  orders: { name: '订单', empty: '还没有订单', card: (o) => orderCard(o, true) },
  feedback: { name: '反馈', empty: '还没有反馈', card: (f) => h('div', { class: 'box' },
    h('div', { class: 'text' }, f.message),
    small(time(f.created_at), f.contact ? `，联系方式：${f.contact}` : '', f.mail_sent ? '' : '，邮件未发出')) },
  errors: { name: '报错', empty: '近 7 天没有报错', card: (e) => h('div', { class: 'box' },
    line(h('span', { class: 'name' }, e.message), h('span', {}, `${num(e.times)} 次`)),
    small(`${e.component || '未知位置'}，最近 ${time(e.last_at)}`)) },
}

/** quiet：自动刷新，失败时保留旧内容 */
async function load({ quiet = false, append = false } = {}) {
  const mine = ++generation
  const { page } = state
  const spec = PAGES[page]
  $('title').textContent = spec.name
  for (const b of $('nav').children) {
    if (b.dataset.page === page) b.setAttribute('aria-current', 'page')
    else b.removeAttribute('aria-current')
  }
  if (!quiet && !append) $('main').replaceChildren(h('p', { class: 'empty' }, '加载中…'))
  try {
    const args = page === 'users' ? { q: state.q, filter: state.filter } : {}
    const r = await api(page, { ...args, offset: append ? state.items.length : 0 })
    if (mine !== generation || stage !== 'ok') return
    state.items = append ? [...state.items, ...r.data] : r.data
    state.more = r.more
    render(spec)
    $('fresh').textContent = `${new Date().toLocaleTimeString('zh-CN')} 更新`
  } catch (e) {
    if (mine !== generation || stage !== 'ok') return
    $('fresh').textContent = '更新失败，点击重试'
    if (append) render(spec)
    else if (!quiet) $('main').replaceChildren(errorBox(e))
  }
}

function render(spec) {
  if (spec.render) { $('main').replaceChildren(spec.render(state.items)); return }
  const more = h('button', { type: 'button', class: 'more', onclick: () => { more.disabled = true; load({ append: true }) } }, '加载更多')
  $('main').replaceChildren(...[
    state.page === 'users' && searchBar(),
    state.items.length ? h('div', { class: 'list' }, state.items.map(spec.card)) : h('p', { class: 'empty' }, spec.empty),
    state.more && more,
  ].filter(Boolean))
}

function searchBar() {
  const input = h('input', { type: 'search', placeholder: '搜邮箱或用户 ID', 'aria-label': '搜索用户', enterkeyhint: 'search', maxlength: 120, value: state.q })
  const apply = () => { state.q = input.value.trim(); state.filter = filter.value; load() }
  const filter = h('select', { 'aria-label': '筛选', onchange: apply },
    [['all', '全部'], ['pro', '会员'], ['banned', '封禁']].map(([v, t]) => h('option', { value: v, selected: v === state.filter }, t)))
  return h('form', { class: 'search', onsubmit: (e) => { e.preventDefault(); apply() } }, input, filter)
}

let currentUser = ''
async function openUser(uid) {
  const box = $('detail')
  currentUser = uid
  const head = (t) => h('div', { class: 'line' }, h('h1', {}, t), h('button', { type: 'button', onclick: () => box.close() }, '关闭'))
  box.replaceChildren(head('用户'), h('p', { class: 'empty' }, '加载中…'))
  if (!box.open) box.showModal()
  let u
  try { u = (await api('user', { q: uid })).data } catch (e) {
    if (currentUser === uid && box.open) box.replaceChildren(head('用户'), errorBox(e))
    return
  }
  if (currentUser !== uid || !box.open) return
  const e = u.ent
  const fact = (k, v) => [h('dt', {}, k), h('dd', {}, v)]
  const auditCard = (a) => h('div', { class: 'box' }, actionName(a.action), a.note ? `：${a.note}` : '', h('div', {}, small(time(a.created_at))))
  box.replaceChildren(head(u.email || '无邮箱账号'),
    h('dl', {},
      fact('会员', !e ? '免费，从未开通' : e.pro ? `${e.plan_name || planName(e.plan_id)}（${sourceName(e.source)}）` : '已失效'),
      e && fact('到期', e.expires_at ? time(e.expires_at) : '永久'),
      u.banned_until && fact('封禁', h('span', { class: 'bad' }, banText(u.banned_until))),
      fact('注册', time(u.created_at)), fact('用户 ID', u.uid),
      fact('内容', `书签 ${num(u.bookmarks)}，分组 ${num(u.groups)}，公开分享 ${num(u.public_groups)}`),
      fact('AI 试用', `已用 ${num(u.ai_trial)} 次`),
      fact('本月用量', u.usage.length ? u.usage.map((x) => `${metricName(x.metric)} ${num(x.amount)}`).join('，') : '无')),
    h('h2', {}, '订单'),
    u.orders.length ? h('div', { class: 'list' }, u.orders.map((o) => orderCard(o, false))) : h('p', { class: 'muted' }, '没有订单'),
    h('h2', {}, '最近记录'),
    u.audit.length ? h('div', { class: 'list' }, u.audit.map(auditCard)) : h('p', { class: 'muted' }, '没有记录'))
  box.scrollTop = 0
}

// ── 启动 ────────────────────────────────────────────────
for (const [key, { name }] of Object.entries(PAGES)) {
  $('nav').append(h('button', { type: 'button', 'data-page': key, onclick: () => { state.page = key; scrollTo(0, 0); load() } }, name))
}
$('logout').addEventListener('click', logout)
$('fresh').addEventListener('click', () => load({ quiet: true }))

/** 自动刷新：页面在前台、没翻页、没在输入时才刷，避免打断操作 */
function autoRefresh() {
  const typing = document.activeElement?.matches('input, select')
  const paged = Array.isArray(state.items) && state.items.length > 50
  if (stage === 'ok' && !document.hidden && !typing && !paged && !$('detail').open) load({ quiet: true })
}
setInterval(autoRefresh, REFRESH_MS)
document.addEventListener('visibilitychange', autoRefresh)

async function start() {
  try { showStage((await api('status')).stage) } catch (e) {
    $('main').replaceChildren(h('div', { class: 'login' }, errorBox(e), h('button', { type: 'button', class: 'primary', onclick: start }, '重试')))
  }
}
start()
