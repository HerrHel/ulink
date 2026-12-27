/** 管理页前端（原生 JS）。所有数据只经 textContent 落到页面，用户提交的内容不会被当成 HTML 执行。 */
const $ = (id) => document.getElementById(id)

if (location.hash.length > 1) {
  sessionStorage.setItem('admin_token', location.hash.slice(1))
  history.replaceState(null, '', '/')
}
const token = sessionStorage.getItem('admin_token') || ''
/** 本机配了哪些渠道的商户密钥（由 /api/meta 告知）；只有 true 的渠道才显示「一键原路退款」 */
let refundChannels = { wechat: false, alipay: false }

/** 建元素：h('button', { class, onclick }, 子节点…) */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag)
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith('on')) el.addEventListener(k.slice(2), v)
    else if (v === true) el.setAttribute(k, '')
    else if (v !== false && v != null) el.setAttribute(k, v)
  }
  el.append(...children.flat().filter((c) => c != null && c !== false).map((c) => (c instanceof Node ? c : String(c))))
  return el
}

async function api(name, { params, body } = {}) {
  const res = await fetch(`/api/${name}${params ? `?${new URLSearchParams(params)}` : ''}`, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-Admin-Token': token, ...(body && { 'Content-Type': 'application/json' }) },
    body: body && JSON.stringify(body),
  })
  const json = await res.json()
  if (!res.ok) throw Object.assign(new Error(json.error || `请求失败 ${res.status}`), { status: res.status })
  return json
}

const time = (v) => (v ? new Date(v).toLocaleString('zh-CN', { dateStyle: 'short', timeStyle: 'short' }) : '—')
const day = (v) => (v ? new Date(v).toLocaleDateString('zh-CN') : '—')
const yuan = (cents) => `¥${(cents / 100).toFixed(2)}`
const num = (v) => Number(v || 0).toLocaleString('zh-CN')
const map = (dict) => (k) => dict[k] || k || '—'
const planName = map({ free: '免费', plus_monthly: 'PRO 月付', pro_quarterly: 'PRO 季付', plus_yearly: 'PRO 年付' })
const channelName = map({ wechat: '微信', alipay: '支付宝', redeem: '兑换码', manual: '手工' })
const statusName = map({ pending: '待支付', paid: '已支付', failed: '已关闭', refunded: '已退款' })
const sourceName = map({ order: '购买', redeem: '兑换码', manual: '人工开通', trial: '试用' })
const actionName = map({
  admin_grant: '延长会员', admin_ban: '封禁', admin_unban: '解封', admin_refund: '登记退款', admin_resolve: '标记异常收款已处理', admin_codes: '创建兑换码', admin_void: '作废兑换码', admin_passkey_add: '绑定指纹设备', admin_passkey_remove: '移除指纹设备',
  admin_login: '登录线上后台', admin_device: '线上后台新设备验证',
  order_create: '创建订单', order_status: '订单状态变化', ban_set: '封禁生效', ban_lift: '封禁解除', share_on: '开启分享', share_off: '关闭分享', share_password_set: '修改分享密码',
})
/** 收了钱却没法发货的原因（与 admin-core.ts 的 PAY_REASONS 对应） */
const payReason = map({ user_gone: '付款时账号已注销，需要退款', refunded: '退款后又付了一笔，需要退款', amount_mismatch: '实付金额与订单不符，请核对后退款', already_permanent: '已是永久会员，多付了一笔，需要退款' })
/** 对账每 10 分钟一次；超过 1 小时没跑完说明停了 */
const reconcileStopped = (d) => !d.reconcile_at || Date.now() - new Date(d.reconcile_at) > 3600e3
const metricName = map({ 'ai.tokens.monthly': 'AI token', 'ai.requests.monthly': 'AI 请求', 'ai.requests': 'AI 请求（计数）', 'ai.chars': 'AI 字符' })

const codeState = map({ unused: '未使用', used: '已使用', void: '已作废', expired: '已过期' })

/** 封禁超过 50 年即视为长期 */
const banText = (v) => (new Date(v) - Date.now() > 50 * 365 * 864e5 ? '长期封禁' : `封禁至 ${time(v)}`)

function toast(text) {
  $('toast').textContent = text
  clearTimeout(toast.timer)
  toast.timer = setTimeout(() => { $('toast').textContent = '' }, 4000)
}
const errorBox = (e) => h('p', { class: 'error', role: 'alert' }, e.message)

/** cols：[表头, 行 → 内容, 单元格类名] */
function table(cols, rows, empty) {
  if (!rows.length) return h('div', { class: 'table empty' }, empty)
  return h('div', { class: 'table' }, h('table', {},
    h('thead', {}, h('tr', {}, cols.map(([name, , cls]) => h('th', { class: cls }, name)))),
    h('tbody', {}, rows.map((r) => h('tr', {}, cols.map(([, get, cls]) => h('td', { class: cls }, get(r))))))))
}

const userLink = (r) => (r.email || r.uid
  ? h('button', { class: 'link', type: 'button', onclick: () => openUser(r.uid) }, r.email || `无邮箱（${r.uid}）`)
  : '—')
const amount = (o) => yuan(o.amount_cents) + (o.refunded_cents ? `（已退 ${yuan(o.refunded_cents)}）` : '')
const refundButton = (o, after) => o.status === 'paid' && ['wechat', 'alipay'].includes(o.channel)
  ? [
    refundChannels[o.channel] && o.amount_cents - (o.refunded_cents || 0) > 0
      ? h('button', { class: 'danger', type: 'button', onclick: () => askAutoRefund(o, after) }, '一键原路退款')
      : null,
    h('button', { class: 'danger', type: 'button', onclick: () => askRefund(o, after) }, '登记退款'),
  ].filter(Boolean)
  : ''

// ── 各页面 ──────────────────────────────────────────────
const state = { page: 'overview', offset: 0, q: '', filter: 'all' }

function pager(more) {
  const go = (d) => { state.offset += d; load() }
  if (!more && !state.offset) return null
  return h('div', { class: 'pager' },
    h('button', { type: 'button', disabled: !state.offset, onclick: () => go(-50) }, '上一页'),
    h('button', { type: 'button', disabled: !more, onclick: () => go(50) }, '下一页'))
}

/** 转化统计：访客走到哪一步流失（口径见迁移 20261224000001_funnel_stats.sql） */
const FUNNEL = [['visit', '访客来访'], ['first_save', '存下第一个书签'], ['login_prompt', '看到登录提醒'], ['auth_open', '打开登录框'],
  ['registered', '注册'], ['purchase_open', '打开购买页'], ['paid', '付费用户']]

/** AI 结果有没有被采纳（口径见迁移 20261225000005_funnel_ai_adoption.sql） */
const ADOPTION = [['organize', '整理未分类'], ['enrich', '补齐备注和标签']]

const pages = {
  overview: ['概览', async () => {
    const [{ data: d }, f] = await Promise.all([api('overview'), api('funnel').then((r) => r.data, () => null)])
    const stat = (name, value, extra) => h('div', { class: 'stat' }, name, h('b', {}, value), h('span', { class: 'muted small' }, extra))
    return h('div', {},
      d.unfulfilled > 0 && h('p', { class: 'error' }, `有 ${num(d.unfulfilled)} 笔收款需要处理。`,
        h('button', { class: 'link', type: 'button', onclick: () => openPage('orders', 'unfulfilled') }, '去处理')),
      d.uncertain > 0 && h('p', { class: 'error' }, `有 ${num(d.uncertain)} 笔订单一直查不到是否已付款，请到商户后台核对。`),
      reconcileStopped(d) && h('p', { class: 'error' }, `自动对账没有在运行，最近一次：${time(d.reconcile_at)}。`),
      h('div', { class: 'stats' },
      stat('注册用户', num(d.users), `近 7 天 +${num(d.new7)}，近 30 天 +${num(d.new30)}`),
      stat('用过云同步', num(d.sync_users), '云端有书签记录的账号'),
      stat('有效会员', num(d.pro), `${num(d.expiring)} 个在 7 天内到期`),
      stat('本月收入', yuan(d.income_month), `累计 ${yuan(d.income_total)}，已扣退款`),
      stat('本月 AI token', num(d.ai_tokens_month), '北京时间自然月'),
      stat('近 7 天反馈', num(d.feedback7), ''),
      stat('近 24 小时报错', num(d.errors1), ''),
      stat('封禁中', num(d.banned), '')),
      h('h3', {}, '转化统计'),
      f?.since
        ? h('div', {}, table([['步骤', (r) => r[1]], ['近 7 天', (r) => num(f.d7[r[0]])], ['近 30 天', (r) => num(f.d30[r[0]])]], FUNNEL),
          h('p', { class: 'muted small' }, `从 ${f.since} 开始统计；来访等按每台设备每天一次计，存书签只计第一次。只有总次数，不含任何访客信息`))
        : h('p', { class: 'muted' }, f ? '还没有数据' : '读不到（迁移 20261224000001 可能还没应用）'),
      // 口径见迁移 20261225000004_admin_funnel_cohorts.sql
      f?.cohorts?.length && h('div', {}, h('h3', {}, '注册后存下自己的书签'),
        table([['注册那周（周一起）', (c) => c.week], ['注册', (c) => num(c.registered)],
          ['24 小时内存过', (c) => `${num(c.own_day1)}（${Math.round(c.own_day1 / c.registered * 100)}%）`], ['至今存过', (c) => num(c.own_ever)]], f.cohorts),
        h('p', { class: 'muted small' }, '不算自带的示例书签；最近一天注册的人还没满 24 小时，数字会再涨')),
      f?.d7?.organize_plan != null && h('div', {}, h('h3', {}, 'AI 结果采纳'),
        table([['功能（近 7 天 / 近 30 天）', (r) => r[1]], ...[['plan', '出了方案'], ['apply', '应用'], ['undo', '撤销']]
          .map(([k, label]) => [label, (r) => `${num(f.d7[`${r[0]}_${k}`])} / ${num(f.d30[`${r[0]}_${k}`])}`])], ADOPTION),
        h('p', { class: 'muted small' }, '每台设备每个动作每天计一次；应用远少于方案，说明结果不合用')))
  }],

  users: ['用户', async () => {
    const { data, more } = await api('users', { params: { q: state.q, filter: state.filter, offset: state.offset } })
    const search = h('input', { type: 'search', placeholder: '按邮箱或用户 ID 搜索，回车查询', 'aria-label': '搜索用户', value: state.q })
    const filter = h('select', { 'aria-label': '筛选' },
      [['all', '全部用户'], ['pro', '有效会员'], ['banned', '封禁中']].map(([v, t]) => h('option', { value: v, selected: v === state.filter }, t)))
    const apply = () => { Object.assign(state, { q: search.value.trim(), filter: filter.value, offset: 0 }); load() }
    search.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) apply() })
    filter.addEventListener('change', apply)
    return h('div', {},
      h('div', { class: 'bar' }, search, filter, h('button', { type: 'button', onclick: apply }, '查询')),
      table([
        ['用户', userLink],
        ['状态', (r) => r.banned_until ? h('span', { class: 'tag bad' }, banText(r.banned_until))
          : r.pro ? h('span', { class: 'tag good' }, planName(r.plan_id)) : h('span', { class: 'tag muted' }, r.expires_at ? '会员已到期' : '免费')],
        ['会员到期', (r) => (r.pro && !r.expires_at ? '永久' : day(r.expires_at))],
        ['书签数', (r) => num(r.bookmarks), 'num'],
        ['最近同步', (r) => time(r.last_sync)],
        ['注册时间', (r) => time(r.created_at)],
      ], data, '没有符合条件的用户'),
      pager(more))
  }],

  orders: ['订单', async () => {
    const { data, more } = await api('orders', { params: { filter: state.filter, offset: state.offset } })
    const filter = h('select', { 'aria-label': '筛选', onchange: () => openPage('orders', filter.value) },
      [['all', '全部订单'], ['unfulfilled', '待处理的收款']].map(([v, t]) => h('option', { value: v, selected: v === state.filter }, t)))
    return h('div', {}, h('div', { class: 'bar' }, filter), table([
      ['下单时间', (r) => time(r.created_at)], ['用户', userLink], ['套餐', (r) => planName(r.plan_id)],
      ['金额', amount, 'num'], ['渠道', (r) => channelName(r.channel)], ['状态', (r) => statusName(r.status)],
      ['待处理', (r) => r.unfulfilled ? h('div', {}, h('span', { class: 'tag bad' }, `${payReason(r.unfulfilled.reason)}（实付 ${r.unfulfilled.paid_cents == null ? '未知' : yuan(r.unfulfilled.paid_cents)}）`),
        h('div', { class: 'muted small' }, `渠道单号 ${r.unfulfilled.channel_order_id || '—'}`),
        h('button', { type: 'button', onclick: () => askResolve(r, load) }, '标记已处理')) : '', 'wrap'],
      ['', (r) => refundButton(r, load)],
    ], data, state.filter === 'unfulfilled' ? '没有待处理的收款' : '还没有订单'), pager(more))
  }],

  codes: ['兑换码', async () => {
    const { data, more } = await api('codes', { params: { offset: state.offset } })
    return h('div', {}, h('div', { class: 'bar' }, h('button', { class: 'primary', type: 'button', onclick: () => askCodes(load) }, '创建兑换码')), table([
      ['创建时间', (r) => time(r.created_at)], ['尾号', (r) => r.tail], ['套餐', (r) => planName(r.plan_id)],
      ['状态', (r) => h('span', { class: `tag ${r.state === 'unused' ? 'good' : 'muted'}` }, codeState(r.state))],
      ['有效期至', (r) => (r.expires_at ? time(r.expires_at) : '永久')],
      ['使用者', (r) => (r.state === 'used' ? `${r.email || '已注销用户'}，${time(r.paid_at)}` : '—')],
      ['用途', (r) => r.note || '—', 'wrap'],
      ['', (r) => (r.state === 'unused' ? h('button', { class: 'danger', type: 'button', onclick: () => askVoid(r, load) }, '作废') : '')],
    ], data, '还没有兑换码'), pager(more))
  }],

  feedback: ['反馈', async () => {
    const { data, more } = await api('feedback', { params: { offset: state.offset } })
    return h('div', {}, table([
      ['时间', (r) => time(r.created_at)], ['内容', (r) => r.message, 'wrap'], ['联系方式', (r) => r.contact || '—'],
      ['版本', (r) => r.app_version || '—'], ['邮件', (r) => (r.mail_sent ? '已发送' : h('span', { class: 'tag bad' }, '未发出'))],
    ], data, '还没有反馈'), pager(more))
  }],

  errors: ['报错', async () => {
    const { data } = await api('errors')
    return h('div', {}, h('p', { class: 'muted' }, '近 7 天，相同报错合并，按次数排序'), table([
      ['报错', (r) => r.message, 'wrap'], ['位置', (r) => r.component || '—'], ['次数', (r) => num(r.times), 'num'],
      ['登录用户数', (r) => num(r.users), 'num'], ['最近一次', (r) => time(r.last_at)],
    ], data, '近 7 天没有报错'))
  }],

  ops: ['操作记录', async () => {
    const { data, more } = await api('ops', { params: { offset: state.offset } })
    const describe = ({ action, detail: d }) => [
      action === 'admin_grant' && `+${d.days} 天，到期 ${day(d.expires_at)}`,
      action === 'admin_ban' && banText(d.banned_until),
      action === 'admin_codes' && `${planName(d.plan_id)} ${d.count} 个`,
      action === 'admin_refund' && `${yuan(d.cents)}${d.full_refund ? '，全额' : ''}${d.downgraded ? '，会员已终止' : d.deducted_days ? `，扣 ${d.deducted_days} 天` : ''}`,
    ].filter(Boolean).join('') || '—'
    return h('div', {}, table([
      ['时间', (r) => time(r.created_at)], ['操作', (r) => actionName(r.action)], ['用户', userLink],
      ['结果', describe], ['原因', (r) => r.detail?.note || '—', 'wrap'],
    ], data, '还没有在管理页做过操作'), pager(more))
  }],
}

let seq = 0
async function load() {
  const mine = ++seq
  for (const b of $('nav').children) {
    if (b.dataset.page === state.page) b.setAttribute('aria-current', 'page')
    else b.removeAttribute('aria-current')
  }
  $('refresh').disabled = true
  if (!$('main').hasChildNodes()) $('main').replaceChildren(h('p', { class: 'muted' }, '加载中…'))
  let view
  try { view = await pages[state.page][1]() } catch (e) { view = errorBox(e) }
  if (mine !== seq) return
  $('main').replaceChildren(view)
  $('refresh').disabled = false
}

// ── 用户诊断（事件文案与手机后台 admin-web/app.js 对应）──────
const itemName = map({ bookmarks: '条书签', groups: '个分组', categories: '个分类' })
const EVENTS = {
  register: () => '注册',
  login: () => '最近一次登录',
  password: () => '设置或修改密码',
  add: (e) => `新增 ${num(e.n)} ${itemName(e.item)}`,
  edit: (e) => `修改 ${num(e.n)} ${itemName(e.item)}`,
  trash: (e) => `把 ${num(e.n)} ${itemName(e.item)}移进回收站`,
  purge: (e) => `彻底删除 ${num(e.n)} ${itemName(e.item)}`,
  ai: (e) => (e.item === 'charges' ? `扣 AI 额度 ${num(e.n)} 次（一次提问扣 1 次）` : `向 AI 发出 ${num(e.n)} 个请求（一次提问可能发几个，不另外扣次）`),
  error: (e) => `报错${e.n > 1 ? ` ${num(e.n)} 次` : ''}`,
  order: (e) => `订单：${planName(e.note)}，${statusName(e.item)}`,
  feedback: () => '提交反馈',
}
const BAD_EVENTS = new Set(['trash', 'purge', 'error'])
const SHOWN = 10

/** 单独加载，失败时不影响下面的资料 */
async function loadDiag(uid, box) {
  box.replaceChildren(h('p', { class: 'muted' }, '正在分析…'))
  let d
  try { d = (await api('diag', { params: { uid } })).data } catch (e) {
    box.replaceChildren(errorBox(e), h('button', { type: 'button', onclick: () => loadDiag(uid, box) }, '重新分析'))
    return
  }
  const rate = (n) => (d.live ? `${Math.round(n / d.live * 100)}%` : '—')
  const stat = (name, value, extra) => h('div', { class: 'stat' }, name, h('b', {}, value), h('span', { class: 'muted small' }, extra))
  const events = (list) => table([
    ['时间', (e) => (time(e.at) === time(e.until) ? time(e.until) : `${time(e.at)} 至 ${time(e.until)}`)],
    ['做了什么', (e) => [h('span', { class: BAD_EVENTS.has(e.kind) ? 'tag bad' : '' }, EVENTS[e.kind]?.(e) || e.kind),
      ['error', 'feedback'].includes(e.kind) && h('div', { class: 'muted small' }, e.note)], 'wrap'],
  ], list, '没有记录')
  const list = h('div', {}, events(d.events.slice(0, SHOWN)))
  const all = d.events.length > SHOWN && h('button', { type: 'button', class: 'more', onclick: () => { list.replaceChildren(events(d.events)); all.remove() } }, `查看全部 ${num(d.events.length)} 条`)
  box.replaceChildren(
    d.alerts.length ? h('ul', { class: 'alerts' }, d.alerts.map((a) => h('li', { class: a.level }, a.text))) : h('p', { class: 'tag good' }, '没有发现异常'),
    h('div', { class: 'stats tight' },
      stat('现有书签', num(d.live), `${num(d.categories)} 个分类`),
      stat('已删除', num(d.trashed + d.purged), `彻底删除 ${num(d.purged)}`),
      d.pro ? stat('AI', 'PRO', '不占试用') : stat('AI 试用剩余', num(Math.max(0, d.trial_limit - d.trial_used)), `共 ${num(d.trial_limit)} 次`),
      stat('有备注', rate(d.noted), `${num(d.noted)} 条`),
      stat('有标签', rate(d.tagged), `${num(d.tagged)} 条`),
      stat('近 7 天报错', num(d.errors7), '次')),
    ...(d.devices ? [h('h3', {}, '登录过的设备'),
      table([['设备', (x) => x.name], ['最近登录', (x) => time(x.at)]], d.devices, '没有查到，可能登录已过期')] : []),
    h('h3', {}, '用户操作时间线'), list, ...(all ? [all] : []),
    h('p', { class: 'muted small' }, `由现存数据推算，不是完整的操作记录。扣次明细只保留约一天${d.total_events > d.events.length ? `；只列出最近 ${d.events.length} 条` : ''}。`))
}

// ── 用户详情 ────────────────────────────────────────────
let currentUser = null
async function openUser(uid) {
  const box = $('detail')
  const fresh = !box.open
  currentUser = uid
  if (fresh) {
    box.replaceChildren(h('p', { class: 'muted' }, '加载中…'))
    box.showModal()
  }
  const close = h('button', { type: 'button', onclick: () => box.close() }, '关闭')
  let u
  try { u = (await api('user', { params: { uid } })).data } catch (e) {
    if (currentUser === uid) box.replaceChildren(close, errorBox(e))
    return
  }
  if (currentUser !== uid) return
  const after = () => { openUser(uid); load() }
  const e = u.ent
  const member = !e ? '免费，从未开通'
    : e.pro ? `${e.plan_name || planName(e.plan_id)}，${e.expires_at ? `${time(e.expires_at)} 到期` : '永久'}（${sourceName(e.source)}）`
      : `已失效，${time(e.expires_at)} 到期`
  const fact = (k, v) => [h('dt', {}, k), h('dd', {}, v)]
  const diag = h('div')
  box.replaceChildren(
    h('div', { class: 'head' }, h('h2', {}, u.email || '无邮箱账号'), close),
    h('dl', {},
      fact('用户 ID', u.uid), fact('注册时间', time(u.created_at)), fact('会员', member),
      u.banned_until && fact('封禁', h('span', { class: 'tag bad' }, banText(u.banned_until))),
      fact('内容数量', `书签 ${num(u.bookmarks)}，分组 ${num(u.groups)}，公开分享 ${num(u.public_groups)}`),
      fact('AI 免费试用', `已用 ${num(u.ai_trial)} 次`),
      fact('本月用量', u.usage.length ? u.usage.map((x) => `${metricName(x.metric)} ${num(x.amount)}`).join('，') : '无')),
    h('div', { class: 'row' },
      !(e?.pro && !e.expires_at) && h('button', { type: 'button', onclick: () => askGrant(u, after) }, '延长会员'),
      u.banned_until
        ? h('button', { type: 'button', onclick: () => askUnban(u, after) }, '解除封禁')
        : h('button', { class: 'danger', type: 'button', onclick: () => askBan(u, after) }, '封禁')),
    h('h3', {}, '诊断'), diag,
    h('h3', {}, '订单'),
    table([['下单时间', (r) => time(r.created_at)], ['套餐', (r) => planName(r.plan_id)], ['金额', amount, 'num'],
      ['渠道', (r) => channelName(r.channel)], ['状态', (r) => statusName(r.status)], ['', (r) => refundButton({ ...r, email: u.email }, after)]],
    u.orders, '没有订单'),
    h('h3', {}, '账号与后台记录'),
    table([['时间', (r) => time(r.created_at)], ['事件', (r) => actionName(r.action)], ['原因', (r) => r.note || '—', 'wrap']], u.audit, '没有记录'))
  loadDiag(uid, diag)
}

// ── 写操作：先填写并确认，再提交 ─────────────────────────
/** done：成功后不直接关闭，而是在弹窗里显示它返回的内容 */
function ask({ title, fields, effect, submit, danger, name, build, after, noteLabel = '原因', done }) {
  const box = $('confirm')
  // 同一个弹窗始终用同一编号：失败后再点「确认」不会重复生效
  const opId = crypto.randomUUID()
  const note = h('input', { required: true, maxlength: 200, placeholder: '会写入操作记录' })
  const result = h('p', { class: 'effect' })
  const update = () => { result.textContent = effect() }
  const ok = h('button', { class: `primary ${danger ? 'danger' : ''}`, type: 'submit' }, submit)
  const cancel = h('button', { type: 'button', onclick: () => box.close() }, '取消')
  const failed = h('div')
  let busy = false
  box.oncancel = (e) => { if (busy) e.preventDefault() }
  const form = h('form', {
    oninput: update,
    onsubmit: async (e) => {
      e.preventDefault()
      if (busy) return
      busy = true
      const inputs = [...form.querySelectorAll('input, select, button')]
      let body
      try { body = { ...build(), note: note.value, opId } } catch (err) { busy = false; failed.replaceChildren(errorBox(err)); return }
      inputs.forEach((x) => { x.disabled = true })
      ok.textContent = '提交中…'
      failed.replaceChildren()
      try {
        const { data } = await api(name, { body })
        if (done) done(box, data)
        else box.close()
        toast(`${title}成功`)
        after()
      } catch (err) {
        failed.replaceChildren(errorBox(err))
        cancel.disabled = false
        ok.disabled = false
        ok.textContent = '重试'
        // 服务端明确拒绝（没有生效）才允许改内容；结果不明时只能原样重试
        if ([400, 409].includes(err.status)) inputs.forEach((x) => { x.disabled = false })
      }
      busy = false
    },
  }, h('h2', {}, title), fields, h('label', {}, noteLabel, note), result, failed, h('div', { class: 'row end' }, cancel, ok))
  update()
  box.replaceChildren(form)
  box.showModal()
}

const who = (u) => u.email || u.uid

function askGrant(u, after) {
  const days = h('input', { type: 'number', min: 1, max: 3660, step: 1, value: 30, required: true })
  const base = u.ent?.pro ? new Date(u.ent.expires_at) : new Date()
  ask({
    title: '延长会员', submit: '确认延长', name: 'grant', after,
    fields: h('label', {}, '增加天数', days),
    effect: () => days.validity.valid ? `${who(u)} 的会员将延长到 ${day(new Date(base.getTime() + days.valueAsNumber * 864e5))}。` : '请输入 1～3660 天。',
    build: () => ({ uid: u.uid, days: days.valueAsNumber }),
  })
}

function askBan(u, after) {
  const span = h('select', {}, [['7', '7 天'], ['30', '30 天'], ['365', '1 年'], ['', '长期']].map(([v, t]) => h('option', { value: v }, t)))
  ask({
    title: '封禁', submit: '确认封禁', danger: true, name: 'ban', after,
    fields: h('label', {}, '时长', span),
    effect: () => `${who(u)} 将不能使用 AI、新开公开分享、购买或兑换会员，AI 对话也不再同步到云端。仍可登录和使用自己的书签，已公开的分享不会自动关闭。`,
    build: () => ({ uid: u.uid, days: span.value ? Number(span.value) : null }),
  })
}

function askUnban(u, after) {
  ask({
    title: '解除封禁', submit: '确认解除', name: 'unban', after,
    effect: () => `${who(u)} 将立即恢复正常。`,
    build: () => ({ uid: u.uid }),
  })
}

function askCodes(after) {
  const pick = (options) => h('select', {}, options.map(([v, t]) => h('option', { value: v }, t)))
  const plan = pick(['plus_monthly', 'pro_quarterly', 'plus_yearly'].map((k) => [k, planName(k)]))
  const count = h('input', { type: 'number', min: 1, max: 10, step: 1, value: 1, required: true })
  const days = h('input', { type: 'number', min: 1, max: 365, step: 1, value: 30, required: true })
  ask({
    title: '创建兑换码', submit: '确认创建', name: 'codes', after, noteLabel: '用途',
    fields: [h('label', {}, '套餐', plan), h('label', {}, '数量（最多 10 个）', count), h('label', {}, '多少天内有效', days)],
    effect: () => (count.validity.valid && days.validity.valid ? `将创建 ${count.value} 个 ${planName(plan.value)} 兑换码，${days.value} 天内有效。` : '数量须为 1～10，有效期须为 1～365 天。'),
    build: () => ({ plan: plan.value, count: count.valueAsNumber, days: days.valueAsNumber }),
    done: showCodes,
  })
}

/** 完整的码只显示这一次：没复制就关要先问 */
function showCodes(box, { codes }) {
  let saved = false
  const close = () => { if (saved || window.confirm('兑换码还没有复制，关掉后就看不到了。确定关闭？')) box.close() }
  const copy = h('button', { class: 'primary', type: 'button', onclick: async () => {
    try { await navigator.clipboard.writeText(codes.join('\n')); saved = true; copy.textContent = '已复制' } catch { copy.textContent = '复制失败，请手动选中复制' }
  } }, codes.length > 1 ? '复制全部' : '复制')
  box.oncancel = (e) => { e.preventDefault(); close() }
  box.replaceChildren(h('h2', {}, `已创建 ${codes.length} 个兑换码`), h('p', {}, '完整的码只在这里显示一次，请现在保存。'),
    h('div', { class: 'codes' }, codes.map((c) => h('code', {}, c))), h('div', { class: 'row end' }, h('button', { type: 'button', onclick: close }, '关闭'), copy))
}

function askVoid(c, after) {
  ask({
    title: '作废兑换码', submit: '确认作废', danger: true, name: 'void', after,
    effect: () => `尾号 ${c.tail} 的 ${planName(c.plan_id)} 兑换码将不能再使用，作废后不能恢复。`,
    build: () => ({ orderId: c.id }),
  })
}

function askResolve(o, after) {
  ask({
    title: '标记已处理', submit: '确认标记', name: 'resolve', after,
    fields: h('p', {}, `这里只做标记，不会退款。请先在${channelName(o.channel)}商户后台处理完。`),
    effect: () => '标记后不再提醒，订单状态和会员都不变。',
    build: () => ({ orderId: o.id }),
  })
}

function askRefund(o, after) {
  const left = o.amount_cents - o.refunded_cents
  const money = h('input', { type: 'number', min: 0.01, max: left / 100, step: 0.01, value: (left / 100).toFixed(2), required: true })
  const cents = () => Math.round(money.valueAsNumber * 100)
  ask({
    title: '登记退款', submit: '确认登记', danger: true, name: 'refund', after,
    fields: [h('p', {}, `这里只做登记，不会把钱退给用户。请先在${channelName(o.channel)}商户后台完成退款。`), h('label', {}, '本次已退金额（元）', money)],
    effect: () => !money.validity.valid ? `请输入 0.01～${(left / 100).toFixed(2)} 元。`
      : cents() >= left ? `${o.email || ''} 的这笔订单将记为全额退款，会扣掉这笔订单的天数；其他订单和人工延长的时长保留，扣完没有剩余时会员立即终止。`
        : `将登记部分退款 ${yuan(cents())}，会员不受影响。`,
    build: () => ({ orderId: o.id, cents: cents() }),
  })
}

/** 一键原路退款：调渠道退款接口退回剩余全部金额，成功后自动登记并扣减会员天数 */
function askAutoRefund(o, after) {
  const left = o.amount_cents - (o.refunded_cents || 0)
  ask({
    title: '一键原路退款', submit: '确认退款', danger: true, name: 'channel-refund', after,
    fields: h('p', {}, `将通过${channelName(o.channel)}支付退款接口，把 ${yuan(left)} 原路退回给付款人；成功后自动登记退款并扣减这笔订单的天数（等同商户后台退款 + 登记退款，但不用手动操作）。`),
    effect: () => `${o.email || ''} 的这笔订单将记为全额退款 ${yuan(left)}，会扣掉这笔订单的天数；其他订单和人工延长的时长保留，扣完没有剩余时会员立即终止。接口受理后一般几分钟到账，最慢 1～3 个工作日。`,
    build: () => ({ orderId: o.id }),
  })
}

function openPage(page, filter = 'all') {
  Object.assign(state, { page, offset: 0, q: '', filter })
  $('main').replaceChildren()
  load()
}

// ── 启动 ────────────────────────────────────────────────
for (const [key, [name]] of Object.entries(pages)) {
  $('nav').append(h('button', { type: 'button', 'data-page': key, onclick: () => openPage(key) }, name))
}
$('refresh').addEventListener('click', load)
api('meta').then(({ mode, label, refund }) => {
  if (refund && typeof refund === 'object') refundChannels = { wechat: Boolean(refund.wechat), alipay: Boolean(refund.alipay) }
  $('env').textContent = mode === 'demo' ? '演示数据' : `线上 ${label}`
  $('env').classList.toggle('demo', mode === 'demo')
  // meta 晚于首屏数据返回：拿到渠道配置后重绘一次，让「一键原路退款」按钮出现
  if (refundChannels.wechat || refundChannels.alipay) load()
}, () => {})
load()
