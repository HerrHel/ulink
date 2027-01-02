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
  el.append(...children.flat(Infinity).filter((c) => c != null && c !== false).map((c) => (c instanceof Node ? c : String(c))))
  return el
}

/** 反馈截图：滚到附近才取，取过的留在内存里；点一下放大，再点收回 */
const shots = new Map()
const bigShots = new Set()
// eslint-disable-next-line no-undef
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
      const { data } = await api('feedback_image', { params: { id, n } })
      shots.set(key, `data:${data.mime};base64,${data.data}`)
      show()
    } catch (e) { el.textContent = `${e.message}，点这里重试` }
  }
  if (shots.has(key)) show()
  else shotSeen.observe(el)
  return el
}

/** 线条图标，画法与主站 src/config/icons.ts 一致（24 格、线宽 2、圆角） */
const ICONS = {
  overview: 'M3 3h7v9H3zM14 3h7v5h-7zM14 12h7v9h-7zM3 16h7v5H3z',
  users: 'M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2M13 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M23 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75',
  orders: 'M3 5h18a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2zM1 10h22',
  codes: 'M20 12v10H4V12M2 7h20v5H2zM12 22V7M12 7H7.5a2.5 2.5 0 1 1 0-5C11 2 12 7 12 7zM12 7h4.5a2.5 2.5 0 1 0 0-5C13 2 12 7 12 7z',
  feedback: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z',
  errors: 'M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0zM12 9v4M12 17h.01',
  ops: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M12 6v6l4 2',
  moon: 'M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z',
  sun: 'M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0M12 1v2M12 21v2M4.22 4.22l1.42 1.42M18.36 18.36l1.42 1.42M1 12h2M21 12h2M4.22 19.78l1.42-1.42M18.36 5.64l1.42-1.42',
}
function icon(name) {
  const ns = 'http://www.w3.org/2000/svg'
  const svg = document.createElementNS(ns, 'svg')
  svg.setAttribute('viewBox', '0 0 24 24')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS(ns, 'path')
  path.setAttribute('d', ICONS[name])
  svg.append(path)
  return svg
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
  admin_grant: '延长会员', admin_ban: '封禁', admin_unban: '解封', admin_mark_internal: '标为内部账号', admin_unmark_internal: '取消内部账号标记', admin_trial_reset: '重置 AI 试用', admin_refund: '登记退款', admin_resolve: '标记异常收款已处理', admin_codes: '创建兑换码', admin_void: '作废兑换码', admin_passkey_add: '绑定指纹设备', admin_passkey_remove: '移除指纹设备',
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

/** cols：[表头, 行 → 内容, 单元格类名]；openRow：点整行（或选中后按 ↑↓）打开谁 */
function table(cols, rows, empty, openRow) {
  if (!rows.length) return h('div', { class: 'table empty' }, empty)
  return h('div', { class: 'table' }, h('table', {},
    h('thead', {}, h('tr', {}, cols.map(([name, , cls]) => h('th', { class: cls }, name)))),
    h('tbody', {}, rows.map((r) => {
      const target = openRow?.(r)
      return h('tr', !target ? {} : { class: 'go', 'data-uid': target.uid, onclick: (e) => {
        // 点按钮、或正在选中文字复制时不打开
        if (!e.target.closest('button, a, summary') && !String(window.getSelection())) openUser(target.uid, target.email)
      } }, cols.map(([, get, cls]) => h('td', { class: cls }, get(r))))
    }))))
}

/** 列表里用「几分钟前」，鼠标停留显示完整时间；超过一周直接显示日期 */
function ago(v) {
  if (!v) return '—'
  const m = Math.floor((Date.now() - new Date(v)) / 60000)
  const text = m < 1 ? '刚刚' : m < 60 ? `${m} 分钟前` : m < 1440 ? `${Math.floor(m / 60)} 小时前` : m < 10080 ? `${Math.floor(m / 1440)} 天前` : day(v)
  return h('span', { title: time(v) }, text)
}
const tag = (kind, text) => h('span', { class: `tag ${kind}` }, text)
const muted = (...c) => h('span', { class: 'muted small' }, ...c)

function copyButton(label, value) {
  return h('button', { class: 'quiet', type: 'button', onclick: async () => {
    try { await navigator.clipboard.writeText(value); toast('已复制') } catch { toast('复制失败，请手动选中复制') }
  } }, label)
}

const amount = (o) => [yuan(o.amount_cents), o.refunded_cents > 0 && h('div', { class: 'muted small' }, `已退 ${yuan(o.refunded_cents)}`)]
const STATUS_KIND = { paid: 'good', refunded: 'bad' }
const orderStatus = (o) => tag(STATUS_KIND[o.status] || 'muted', statusName(o.status))
const canRefund = (o) => o.status === 'paid' && ['wechat', 'alipay'].includes(o.channel)
function refundButtons(o, after) {
  if (!canRefund(o)) return ''
  const auto = refundChannels[o.channel] && o.amount_cents - (o.refunded_cents || 0) > 0
  return h('div', { class: 'acts' },
    auto && h('button', { class: 'danger', type: 'button', onclick: () => askAutoRefund(o, after) }, '原路退款'),
    h('button', { class: auto ? 'quiet' : 'danger', type: 'button', title: '钱已在商户后台退过，这里只记账', onclick: () => askRefund(o, after) }, '登记退款'))
}

// ── 页面状态：记在浏览器历史里，后退 / 刷新都能回到原处 ──────
const PAGE_SIZE = 50
const state = { page: 'overview', offset: 0, q: '', filter: 'all', uid: '', ...history.state }
/** 看过的内容先显示再更新，切换不闪「加载中」；只在内存里 */
const cache = new Map()
const cacheKey = () => [state.page, state.filter, state.q, state.offset].join('|')
const remember = (push) => history[push ? 'pushState' : 'replaceState']({ ...state }, '', '/')

function go(page, { filter = 'all', q = '' } = {}) {
  Object.assign(state, { page, filter, q, offset: 0 })
  remember(true)
  showPage()
}
function refine(change) {
  Object.assign(state, { offset: 0 }, change)
  remember(false)
  load()
}
window.addEventListener('popstate', (e) => {
  if ($('confirm').open) { history.pushState({ ...state }, '', '/'); return }
  const before = state.page + state.filter + state.q + state.offset
  Object.assign(state, { page: 'overview', offset: 0, q: '', filter: 'all', uid: '' }, e.state)
  if (state.page + state.filter + state.q + state.offset !== before) showPage()
  if (state.uid) showUser(state.uid)
  else hidePanel()
})

function pager(more, count) {
  if (!more && !state.offset) return null
  const move = (d) => { state.offset += d; remember(false); load(); window.scrollTo(0, 0) }
  return h('div', { class: 'pager' },
    h('button', { type: 'button', disabled: !state.offset, onclick: () => move(-PAGE_SIZE) }, '上一页'),
    h('span', { class: 'muted' }, `第 ${num(state.offset + 1)}～${num(state.offset + count)} 条`),
    h('button', { type: 'button', disabled: !more, onclick: () => move(PAGE_SIZE) }, '下一页'))
}

/** 一排筛选按钮 */
function chips(label, options) {
  const box = h('div', { class: 'chips', role: 'group', 'aria-label': label }, options.map(([v, text]) =>
    h('button', { type: 'button', 'aria-pressed': String(v === state.filter), onclick: (e) => {
      for (const b of box.children) b.setAttribute('aria-pressed', String(b === e.currentTarget))
      refine({ filter: v })
    } }, text)))
  return box
}

function searchBox() {
  let timer
  const apply = () => { clearTimeout(timer); if (input.value.trim() !== state.q) refine({ q: input.value.trim() }) }
  const input = h('input', { id: 'search', type: 'search', placeholder: '搜邮箱或用户 ID', 'aria-label': '搜索用户', maxlength: 120, value: state.q,
    // 停止输入就搜；拼音还没选完字时不搜
    oninput: (e) => { clearTimeout(timer); if (!e.isComposing) timer = setTimeout(apply, 300) },
    oncompositionend: () => { timer = setTimeout(apply, 300) },
    onkeydown: (e) => { if (e.key === 'Enter' && !e.isComposing) apply() } })
  return input
}

/** 转化统计：访客走到哪一步流失（口径见迁移 20261224000001_funnel_stats.sql） */
const FUNNEL = [['visit', '访客来访'], ['first_save', '存下第一个书签'], ['login_prompt', '看到登录提醒'], ['auth_open', '打开登录框'],
  ['registered', '注册'], ['purchase_open', '打开购买页'], ['paid', '付费用户']]

/** AI 结果有没有被采纳（口径见迁移 20261225000005_funnel_ai_adoption.sql） */
const ADOPTION = [['organize', '整理未分类'], ['enrich', '补齐备注和标签']]

/** 导入书签文件时带不带子文件夹（口径见迁移 20261229000010_funnel_import_folders.sql） */
const IMPORTS = [['import_file', '导入书签文件'], ['import_nested', '其中带子文件夹'], ['import_nested_tags', '子文件夹转成标签']]

const stat = (name, value, extra, onclick) => h(onclick ? 'button' : 'div', { class: 'stat', ...(onclick && { type: 'button', onclick }) },
  h('span', {}, name), h('b', {}, value), muted(extra))
const card = (title, ...c) => h('section', { class: 'card' }, h('h3', {}, title), ...c)

/** tools：页面顶部的搜索 / 筛选，只建一次，刷新时不动它，正在输入的字不会丢 */
const pages = {
  overview: { name: '概览', view: async () => {
    const quiet = (name) => api(name).then((r) => r.data, () => null)
    const [{ data: d }, health, f, a] = await Promise.all([api('overview'), quiet('health'), quiet('funnel'), quiet('active')])
    badge('orders', d.unfulfilled)
    const warn = (text, act) => h('div', { class: 'error line' }, h('span', {}, text), act)
    return h('div', {},
      health ? card('数据健康', [
        h('p', {}, `最近备份 ${health.backup_day || '未找到'} · 数据表及索引 ${(Number(health.table_bytes) / 1048576).toFixed(1)} MiB`),
        h('p', {}, `缺失或自指的父书签 ${num(health.parents)} · 失效组成员 ${num(health.members)} · 同组重复成员 ${num(health.duplicates)} · 异常成员列表 ${num(health.malformed)} · 缺失分类 ${num(health.categories)}`),
        h('p', { class: 'muted small' }, '仅统计活跃记录的引用，回收站内仍存在的目标不算缺失。请核实后再处理。'),
      ]) : warn('数据健康信息暂不可用'),
      d.unfulfilled > 0 && warn(`有 ${num(d.unfulfilled)} 笔收款需要处理`, h('button', { type: 'button', onclick: () => go('orders', { filter: 'unfulfilled' }) }, '去处理')),
      d.uncertain > 0 && warn(`有 ${num(d.uncertain)} 笔订单一直查不到是否已付款，请到商户后台核对`),
      reconcileStopped(d) && warn(`自动对账没有在运行，最近一次：${time(d.reconcile_at)}`),
      h('div', { class: 'stats' },
        stat('注册用户', num(d.users), `近 7 天 +${num(d.new7)}，近 30 天 +${num(d.new30)}`, () => go('users')),
        stat('有效会员', num(d.pro), `${num(d.expiring)} 个在 7 天内到期`, () => go('users', { filter: 'pro' })),
        stat('本月收入', yuan(d.income_month), `累计 ${yuan(d.income_total)}，已扣退款`, () => go('orders')),
        stat('近 24 小时报错', num(d.errors1), '点开看近 7 天', () => go('errors')),
        stat('近 7 天反馈', num(d.feedback7), '点开看全部', () => go('feedback')),
        stat('封禁中', num(d.banned), '点开看名单', () => go('users', { filter: 'banned' })),
        stat('用过云同步', num(d.sync_users), '云端有书签记录的账号'),
        stat('本月 AI token', num(d.ai_tokens_month), '北京时间自然月')),
      d.internal > 0 && h('p', { class: 'muted small' }, `以上人数、会员和 AI 用量已排除 ${num(d.internal)} 个内部账号；收入和报错包含全部账号。`),
      d.closed > 0 && h('p', { class: 'muted small' }, `另有 ${num(d.closed)} 个已注销账号的登录记录待删除，不算在用户里。 `, h('button', { type: 'button', onclick: () => go('users', { filter: 'closed' }) }, '查看')),
      h('div', { class: 'cols' },
        card('转化统计', f?.since
          ? [table([['步骤', (r) => r[1]], ['近 7 天', (r) => num(f.d7[r[0]]), 'num'], ['近 30 天', (r) => num(f.d30[r[0]]), 'num']], FUNNEL),
            h('p', { class: 'muted small' }, `从 ${f.since} 开始统计；来访等按每台设备每天一次计，存书签只计第一次。只有总次数，不含任何访客信息`)]
          : h('p', { class: 'muted' }, f ? '还没有数据' : '暂时读不到')),
        h('div', {},
          // 口径见迁移 20261225000004_admin_funnel_cohorts.sql
          f?.cohorts?.length > 0 && card('注册后存下自己的书签',
            table([['注册那周（周一起）', (c) => c.week], ['注册', (c) => num(c.registered), 'num'],
              ['24 小时内存过', (c) => `${num(c.own_day1)}（${Math.round(c.own_day1 / c.registered * 100)}%）`, 'num'], ['至今存过', (c) => num(c.own_ever), 'num']], f.cohorts),
            h('p', { class: 'muted small' }, '不算自带的示例书签；最近一天注册的人还没满 24 小时，数字会再涨')),
          // 口径见迁移 20270102000001_last_seen_at.sql
          a?.since && card('登录用户回访', h('dl', {},
            fact('近 7 天来过', `${num(a.d7)} 人`), fact('近 30 天来过', `${num(a.d30)} 人`),
            fact('注册 7 天后还回来', a.due ? `${num(a.back)} / ${num(a.due)}（${Math.round(a.back / a.due * 100)}%）` : '还没有注册满 7 天的人')),
            h('p', { class: 'muted small' }, `从 ${a.since} 开始记；没登录的访客不在内`)),
          f?.d7?.organize_plan != null && card('AI 结果采纳',
            table([['近 7 天 / 近 30 天', (r) => r[1]], ...[['plan', '出了方案'], ['apply', '应用'], ['undo', '撤销']]
              .map(([k, label]) => [label, (r) => `${num(f.d7[`${r[0]}_${k}`])} / ${num(f.d30[`${r[0]}_${k}`])}`, 'num'])], ADOPTION),
            h('p', { class: 'muted small' }, '每台设备每个动作每天计一次；应用远少于方案，说明结果不合用')),
          f?.d7?.import_file != null && card('导入书签文件',
            table([['动作', (r) => r[1]], ['近 7 天', (r) => num(f.d7[r[0]]), 'num'], ['近 30 天', (r) => num(f.d30[r[0]]), 'num']], IMPORTS),
            h('p', { class: 'muted small' }, '每台设备每个动作每天计一次；带子文件夹的占多数时，再考虑做子分类')))))
  } },

  users: { name: '用户', tools: () => [searchBox(), chips('筛选', [['all', '真实用户'], ['pro', '会员'], ['banned', '封禁中'], ['internal', '内部账号'], ['closed', '已注销']])], view: async () => {
    const { data, more } = await api('users', { params: { q: state.q, filter: state.filter, offset: state.offset } })
    return h('div', {}, table([
      ['用户', (r) => r.email || `无邮箱（${r.uid}）`, 'main'],
      ['状态', (r) => [r.internal && tag('muted', '内部'), r.closed_at && tag('muted', '已注销'), r.banned_until ? tag('bad', '封禁中') : !r.closed_at && (r.pro ? tag('good', planName(r.plan_id)) : tag('muted', r.expires_at ? '会员已到期' : '免费'))]],
      ['会员到期', (r) => (r.pro && !r.expires_at ? '永久' : day(r.expires_at)), 'extra'],
      ['书签', (r) => num(r.bookmarks), 'num'],
      ['最近同步', (r) => ago(r.last_sync)],
      ['注册', (r) => ago(r.created_at), 'extra'],
    ], data, '没有符合条件的用户', (r) => r), pager(more, data.length))
  } },

  orders: { name: '订单', tools: () => [chips('筛选', [['all', '全部'], ['unfulfilled', '待处理的收款']])], view: async () => {
    const { data, more } = await api('orders', { params: { filter: state.filter, offset: state.offset } })
    const problem = (u) => h('div', { class: 'small' }, tag('bad', payReason(u.reason)),
      h('div', { class: 'muted' }, `实付 ${u.paid_cents == null ? '未知' : yuan(u.paid_cents)}，渠道单号 ${u.channel_order_id || '—'}`))
    return h('div', {}, table([
      ['用户', (r) => [r.email || (r.uid === 'unassigned' ? '没有人使用的兑换码' : '已注销或未知用户'), r.unfulfilled && problem(r.unfulfilled)], 'main'],
      ['套餐', (r) => planName(r.plan_id)], ['金额', amount, 'num'], ['渠道', (r) => channelName(r.channel), 'extra'],
      ['状态', orderStatus], ['下单', (r) => ago(r.created_at)],
      ['', (r) => h('div', { class: 'acts' }, r.unfulfilled && h('button', { type: 'button', onclick: () => askResolve(r, changed) }, '标记已处理'), refundButtons(r, changed)), 'end'],
    ], data, state.filter === 'unfulfilled' ? '没有待处理的收款' : '还没有订单', (r) => r.email && r), pager(more, data.length))
  } },

  codes: { name: '兑换码', tools: () => [h('button', { class: 'primary', type: 'button', onclick: () => askCodes(changed) }, '创建兑换码')], view: async () => {
    const { data, more } = await api('codes', { params: { offset: state.offset } })
    return h('div', {}, table([
      ['尾号', (r) => h('code', {}, r.tail)], ['套餐', (r) => planName(r.plan_id)],
      ['状态', (r) => tag(r.state === 'unused' ? 'good' : 'muted', codeState(r.state))],
      ['用途', (r) => r.note || '—', 'wrap'],
      ['使用者', (r) => (r.state === 'used' ? [r.email || '已注销用户', h('div', { class: 'muted small' }, ago(r.paid_at))] : '—')],
      ['有效期至', (r) => (r.expires_at ? day(r.expires_at) : '永久')], ['创建', (r) => ago(r.created_at), 'extra'],
      ['', (r) => (r.state === 'unused' ? h('div', { class: 'acts' }, h('button', { class: 'quiet', type: 'button', onclick: () => askVoid(r, changed) }, '作废')) : ''), 'end'],
    ], data, '还没有兑换码'), pager(more, data.length))
  } },

  feedback: { name: '反馈', view: async () => {
    const { data, more } = await api('feedback', { params: { offset: state.offset } })
    if (!data.length) return h('div', { class: 'table empty' }, '还没有反馈')
    return h('div', { class: 'read' }, data.map((f) => h('article', { class: 'card' },
      h('p', { class: 'text' }, f.message),
      f.images?.length > 0 && h('div', { class: 'shots' }, f.images.map((n) => shot(f.id, n))),
      h('div', { class: 'line' }, h('span', { class: 'muted small' }, ago(f.created_at), f.contact ? `，${f.contact}` : '，没留联系方式', f.app_version ? `，版本 ${f.app_version}` : '', f.mail_sent ? '' : '，提醒邮件未发出'),
        h('div', { class: 'acts' }, f.uid && h('button', { class: 'quiet', type: 'button', onclick: () => askReply(f, () => load()) }, f.reply ? '修改回信' : '写回信'),
          f.contact && copyButton('复制联系方式', f.contact),
          (f.uid || /^\S+@\S+$/.test(f.contact || '')) && h('button', { class: 'quiet', type: 'button', onclick: () => go('users', { q: f.uid || f.contact }) }, '查这个用户'))),
      f.reply && h('p', { class: 'text muted' }, '回信（', ago(f.replied_at), `，${f.read_at ? '对方已看' : '对方还没看'}）：${f.reply}`))), pager(more, data.length))
  } },

  errors: { name: '报错', view: async () => {
    const { data } = await api('errors')
    return h('div', {}, table([
      ['报错（近 7 天，相同的合并）', (r) => clamp(r.message), 'wrap'], ['位置', (r) => r.component || '—', 'extra'], ['次数', (r) => num(r.times), 'num'],
      ['登录用户', (r) => num(r.users), 'num'], ['最近一次', (r) => ago(r.last_at)],
    ], data, '近 7 天没有报错'))
  } },

  ops: { name: '操作记录', view: async () => {
    const { data, more } = await api('ops', { params: { offset: state.offset } })
    const describe = ({ action, detail: d }) => [
      action === 'admin_trial_reset' && `已用 ${d.used} 次清零，可再用 ${d.limit} 次`,
      action === 'admin_grant' && `+${d.days} 天，到期 ${day(d.expires_at)}`,
      action === 'admin_ban' && banText(d.banned_until),
      action === 'admin_codes' && `${planName(d.plan_id)} ${d.count} 个`,
      action === 'admin_refund' && `${yuan(d.cents)}${d.full_refund ? '，全额' : ''}${d.downgraded ? '，会员已终止' : d.deducted_days ? `，扣 ${d.deducted_days} 天` : ''}`,
    ].filter(Boolean).join('') || '—'
    return h('div', {}, table([
      ['操作', (r) => actionName(r.action)], ['用户', (r) => r.email || r.uid || '—'], ['结果', describe],
      ['原因', (r) => r.detail?.note || '—', 'wrap'], ['时间', (r) => ago(r.created_at)],
    ], data, '还没有在管理页做过操作', (r) => r.email && r), pager(more, data.length))
  } },
}

/** 长文字先显示两行，点一下展开 */
const clamp = (text) => h('div', { class: 'clamp', title: '点一下展开 / 收起', onclick: (e) => { if (!String(window.getSelection())) e.currentTarget.classList.toggle('clamp') } }, text)

/** 左侧导航上的待处理数字 */
function badge(page, n) {
  document.querySelector(`[data-page="${page}"] .badge`).textContent = n > 0 ? num(n) : ''
}

/** 不在概览页时也要看得到待处理的收款 */
const countTodo = () => api('overview').then(({ data }) => badge('orders', data.unfulfilled), () => {})

function showPage() {
  const spec = pages[state.page]
  document.title = `${spec.name} · 与链后台`
  $('title').textContent = spec.name
  $('tools').replaceChildren(...(spec.tools?.() || []))
  $('main').replaceChildren()
  window.scrollTo(0, 0)
  for (const b of $('nav').children) {
    if (b.dataset.page === state.page) b.setAttribute('aria-current', 'page')
    else b.removeAttribute('aria-current')
  }
  load()
}

let seq = 0
/** quiet：自动刷新，失败时保留现有内容 */
async function load({ quiet = false } = {}) {
  const mine = ++seq
  const key = cacheKey()
  const old = cache.get(key)
  const put = (view) => { $('main').replaceChildren(view); paintSelected() }
  if (old && !quiet) put(old)
  $('main').classList.toggle('stale', !quiet && !old && $('main').hasChildNodes())
  $('fresh').textContent = '更新中…'
  // 很快就回来的不显示「加载中」，免得闪一下
  const slow = setTimeout(() => { if (mine === seq && !$('main').hasChildNodes()) put(h('p', { class: 'muted' }, '加载中…')) }, 250)
  try {
    const view = await pages[state.page].view()
    if (mine !== seq) return
    cache.set(key, view)
    put(view)
    $('fresh').textContent = `${new Date().toLocaleTimeString('zh-CN')} 更新`
  } catch (e) {
    if (mine !== seq) return
    $('fresh').textContent = '更新失败'
    if (!quiet && !old) put(h('div', {}, errorBox(e), h('button', { type: 'button', onclick: () => load() }, '重试')))
  } finally {
    clearTimeout(slow)
    if (mine === seq) $('main').classList.remove('stale')
  }
}

/** 做完操作：旧缓存作废，列表与打开着的用户一起更新 */
function changed() {
  cache.clear()
  users.clear()
  load({ quiet: true })
  if (state.page !== 'overview') countTodo()
  if (state.uid) showUser(state.uid)
}

// ── 用户诊断（事件文案与手机后台 admin-web/app.js 对应）──────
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
const dayOf = (v) => new Date(v).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'short' })

function diagView(d) {
  const rate = (n) => (d.live ? `${Math.round(n / d.live * 100)}%` : '—')
  return h('div', {},
    d.alerts.length ? h('ul', { class: 'alerts' }, d.alerts.map((a) => h('li', { class: a.level }, a.text))) : h('p', { class: 'tag good' }, '没有发现异常'),
    h('div', { class: 'stats tight' },
      stat('现有书签', num(d.live), `${num(d.categories)} 个分类`),
      stat('已删除', num(d.trashed + d.purged), `彻底删除 ${num(d.purged)}`),
      d.pro ? stat('AI', 'PRO', '不占试用') : stat('AI 试用剩余', num(Math.max(0, d.trial_limit - d.trial_used)), `共 ${num(d.trial_limit)} 次`),
      stat('有备注', rate(d.noted), `${num(d.noted)} 条`),
      stat('有标签', rate(d.tagged), `${num(d.tagged)} 条`),
      stat('近 7 天报错', num(d.errors7), '次')),
    d.active?.since && [h('h3', {}, '来访'), h('dl', {}, d.active.at && fact('最后一次来', [time(d.active.at), Date.now() - new Date(d.active.at) < 6048e5 && ['，', ago(d.active.at)]]),
      fact('近 30 天来过', d.active.last ? `${num(d.active.d30)} 天${d.active.at ? '' : `，最近 ${d.active.last}`}` : `${d.active.since} 起没来过`))],
    d.devices && [h('h3', {}, '登录过的设备'), d.devices.length
      ? h('dl', {}, d.devices.map((x) => fact(x.name, ['最近登录 ', ago(x.at)]))) : h('p', { class: 'muted' }, '没有查到，可能登录已过期')])
}

/** 按天分段，新的在前 */
function timelineView(d) {
  const days = new Map()
  for (const e of d.events) {
    const k = dayOf(e.until)
    days.set(k, [...(days.get(k) || []), e])
  }
  return h('div', {},
    [...days].map(([name, list]) => h('section', { class: 'day' }, h('h3', {}, name), h('ul', {}, list.map((e) => {
      const from = dayOf(e.at) === name ? clock(e.at) : time(e.at)
      return h('li', {}, h('span', { class: 'when' }, clock(e.until)), h('div', {},
        h('span', { class: BAD_EVENTS.has(e.kind) ? 'bad' : e.kind === 'resync' ? 'muted' : '' }, EVENTS[e.kind]?.(e) || e.kind),
        from !== clock(e.until) && muted(` 从 ${from} 开始`),
        ['error', 'feedback'].includes(e.kind) && h('div', { class: 'muted small' }, clamp(e.note))))
    })))),
    !d.events.length && h('p', { class: 'muted' }, '没有记录'),
    h('p', { class: 'muted small' }, `由现存数据推算，不是完整的操作记录。扣次明细只保留约一天${d.total_events > d.events.length ? `；只列出最近 ${d.events.length} 条` : ''}。`))
}

// ── 用户详情：右侧面板，不挡列表 ─────────────────────────
const fact = (k, v) => [h('dt', {}, k), h('dd', {}, v)]
const users = new Map()
/** 换用户时停在同一个标签，方便连续对比 */
let tab = 'info'

function openUser(uid, email) {
  state.uid = uid
  remember(false)
  showUser(uid, email)
}
function closeUser() {
  state.uid = ''
  remember(false)
  hidePanel()
}
function hidePanel() {
  state.uid = ''
  $('detail').hidden = true
  document.body.classList.remove('split')
  paintSelected()
}
function paintSelected() {
  for (const tr of document.querySelectorAll('#main tr.go')) tr.classList.toggle('on', tr.dataset.uid === state.uid)
}

function showUser(uid, email = '') {
  const box = $('detail')
  box.hidden = false
  document.body.classList.add('split')
  paintSelected()
  const close = h('button', { class: 'quiet', type: 'button', title: 'Esc', onclick: closeUser }, '关闭')
  const old = users.get(uid)
  if (old) renderUser(old, close)
  else box.replaceChildren(h('div', { class: 'head' }, h('h2', {}, email || '用户'), close), h('p', { class: 'muted' }, '加载中…'))
  const entry = { diag: old?.diag }
  const current = () => state.uid === uid && !box.hidden
  const fail = (e) => { if (current()) box.replaceChildren(h('div', { class: 'head' }, h('h2', {}, email || '用户'), close), errorBox(e), h('button', { type: 'button', onclick: () => showUser(uid, email) }, '重试')) }
  api('user', { params: { uid } }).then(({ data }) => {
    entry.user = data
    users.set(uid, entry)
    if (current()) renderUser(entry, close)
  }, fail)
  // 诊断单独加载，失败时不影响其他资料
  api('diag', { params: { uid } }).then(({ data }) => { entry.diag = data; entry.error = null }, (e) => { entry.error = e })
    .then(() => { if (entry.user && current()) renderUser(entry, close) })
}

function renderUser(entry, close) {
  const { user: u, diag, error } = entry
  const e = u.ent
  const box = $('detail')
  const top = box.dataset.uid === u.uid ? box.scrollTop : 0
  const member = !e ? '免费，从未开通'
    : e.pro ? `${planName(e.plan_id)}，${e.expires_at ? `${time(e.expires_at)} 到期` : '永久'}（${sourceName(e.source)}）` : `已失效，${time(e.expires_at)} 到期`
  const waiting = () => (error ? h('div', {}, errorBox(error), h('button', { type: 'button', onclick: () => showUser(u.uid, u.email) }, '重新分析')) : h('p', { class: 'muted' }, '正在分析…'))
  const tabs = {
    info: ['概况', () => [u.closed_at ? h('div', {}, h('p', { class: 'muted' }, `这个账号已于 ${time(u.closed_at)} 注销，书签等数据已清空，只剩登录记录。核对后到云开发控制台的用户管理里删除。`), u.banned_until && h('p', { class: 'bad' }, '注意：账号还在封禁中，删除后对方可以用同一邮箱重新注册，等于提前解封。')) : diag ? diagView(diag) : waiting(), h('h3', {}, '账号资料'), h('dl', {},
      fact('注册时间', time(u.created_at)), fact('会员', member),
      fact('分组 / 公开分享', `${num(u.groups)} / ${num(u.public_groups)}`),
      fact('本月用量', u.usage.length ? u.usage.map((x) => `${metricName(x.metric)} ${num(x.amount)}`).join('，') : '无'),
      fact('用户 ID', u.uid))]],
    events: [`操作时间线${diag ? ` ${num(diag.total_events)}` : ''}`, () => (diag ? timelineView(diag) : waiting())],
    orders: [`订单 ${u.orders.length}`, () => (u.orders.length ? u.orders.map((o) => h('div', { class: 'card' },
      h('div', { class: 'line' }, h('b', {}, `${planName(o.plan_id)} ${yuan(o.amount_cents)}`), orderStatus(o)),
      h('div', { class: 'muted small' }, `${channelName(o.channel)}，${time(o.created_at)} 下单${o.refunded_cents ? `，已退 ${yuan(o.refunded_cents)}` : ''}`),
      refundButtons({ ...o, email: u.email }, changed))) : h('p', { class: 'muted' }, '没有订单'))],
    audit: [`账号记录 ${u.audit.length}`, () => table([['事件', (r) => actionName(r.action)], ['原因', (r) => r.note || '—', 'wrap'], ['时间', (r) => ago(r.created_at)]], u.audit, '没有记录')],
  }
  const body = h('div', { class: 'body' })
  const bar = h('div', { class: 'tabs', role: 'tablist' }, Object.entries(tabs).map(([k, [name]]) =>
    h('button', { type: 'button', role: 'tab', 'data-tab': k, onclick: () => { tab = k; paint(); box.scrollTop = 0 } }, name)))
  const paint = () => {
    for (const b of bar.children) b.setAttribute('aria-selected', String(b.dataset.tab === tab))
    body.replaceChildren(...[tabs[tab][1]()].flat())
  }
  paint()
  box.replaceChildren(h('div', { class: 'top' },
    h('div', { class: 'head' }, h('div', {}, h('h2', {}, u.email || '无邮箱账号'),
      h('div', { class: 'small' }, tag(e?.pro ? 'good' : 'muted', e?.pro ? `${planName(e.plan_id)}，${e.expires_at ? `${day(e.expires_at)} 到期` : '永久'}` : e ? '会员已失效' : '免费'),
        u.internal && tag('muted', '内部账号'), u.closed_at && tag('muted', '已注销'), u.banned_until && tag('bad', banText(u.banned_until)), h('span', { class: 'muted' }, ago(u.created_at), '注册'))), close),
    h('div', { class: 'acts' },
      !u.closed_at && !(e?.pro && !e.expires_at) && h('button', { type: 'button', onclick: () => askGrant(u, changed) }, '延长会员'),
      u.ai_trial > 0 && h('button', { type: 'button', onclick: () => askTrialReset(u, diag?.trial_limit, changed) }, '重置试用'),
      u.banned_until ? h('button', { type: 'button', onclick: () => askUnban(u, changed) }, '解除封禁')
        : !u.closed_at && h('button', { class: 'danger', type: 'button', onclick: () => askBan(u, changed) }, '封禁'),
      !u.closed_at && h('button', { type: 'button', onclick: () => askInternal(u, changed) }, u.internal ? '取消内部标记' : '标为内部账号'),
      u.email && copyButton('复制邮箱', u.email), copyButton('复制 ID', u.uid)), bar), body)
  box.dataset.uid = u.uid
  box.scrollTop = top
}

// ── 写操作：先填写并确认，再提交 ─────────────────────────
/** 常用原因：点一下就填好 */
const NOTES = {
  grant: ['补偿', '活动赠送', '感谢反馈'], ban: ['违规内容', '恶意刷量', '滥用分享'], unban: ['误封', '申诉通过'],
  mark_internal: ['我自己的账号', '测试账号'], unmark_internal: ['标错了', '改为正常使用'],
  refund: ['用户申请退款', '重复付款'], 'channel-refund': ['用户申请退款', '重复付款', '测试订单'], resolve: ['已在商户后台退款', '已核对，无需退款'],
  'trial-reset': ['补偿', '感谢反馈', '测试账号'], codes: ['送朋友', '活动赠送', '补偿', '测试'], void: ['不再需要', '发错了'],
}
const lastNotes = new Map()

/** 输入框下面的一排快捷选项 */
const picks = (input, options) => h('div', { class: 'chips' }, options.map(([v, text]) => h('button', { type: 'button', onclick: () => {
  input.value = v
  input.dispatchEvent(new Event('input', { bubbles: true }))
  input.focus()
} }, text)))

/** done：成功后不直接关闭，而是在弹窗里显示它返回的内容 */
function ask({ title, fields, effect, submit, danger, name, build, after, noteLabel = '原因', done }) {
  const box = $('confirm')
  // 同一个弹窗始终用同一编号：失败后再点「确认」不会重复生效
  const opId = crypto.randomUUID()
  const note = h('input', { required: true, maxlength: 200, autocomplete: 'off', placeholder: '点下面的常用项，或自己写' })
  // 上次做同类操作填过的排在前面
  // 没有常用原因的操作（回信）不用另填原因
  const common = NOTES[name] && [...new Set([...(lastNotes.get(name) || []), ...NOTES[name]])].slice(0, 5)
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
      const inputs = [...form.querySelectorAll('input, select, textarea, button')]
      let body
      try { body = { ...build(), ...(common && { note: note.value }), opId } } catch (err) { busy = false; failed.replaceChildren(errorBox(err)); return }
      inputs.forEach((x) => { x.disabled = true })
      ok.textContent = '提交中…'
      failed.replaceChildren()
      try {
        const { data } = await api(name, { body })
        if (common) lastNotes.set(name, [note.value.trim()])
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
  }, h('h2', {}, title), fields, common && [h('label', {}, noteLabel, note), picks(note, common.map((t) => [t, t]))], result, failed, h('div', { class: 'row end' }, cancel, ok))
  update()
  box.replaceChildren(form)
  box.showModal()
  // 有要填的先填，否则直接停在原因
  ;(form.querySelector('label input:not([type=hidden]), label select, label textarea') || note).focus()
}

const who = (u) => u.email || u.uid

function askGrant(u, after) {
  const days = h('input', { type: 'number', min: 1, max: 3660, step: 1, value: 30, required: true })
  const base = u.ent?.pro ? new Date(u.ent.expires_at) : new Date()
  ask({
    title: '延长会员', submit: '确认延长', name: 'grant', after,
    fields: [h('label', {}, '增加天数', days), picks(days, [7, 30, 90, 365].map((n) => [n, `${n} 天`]))],
    effect: () => days.validity.valid ? `${who(u)} 的会员将延长到 ${day(new Date(base.getTime() + days.valueAsNumber * 864e5))}。` : '请输入 1～3660 天。',
    build: () => ({ uid: u.uid, days: days.valueAsNumber }),
  })
}

function askReply(f, after) {
  const reply = h('textarea', { rows: 7, maxlength: 1000, required: true })
  reply.value = f.reply || ''
  ask({
    title: '回复反馈', submit: '确认发送', name: 'reply', after,
    fields: [h('p', { class: 'muted small' }, clamp(f.message)), h('label', {}, '回信（最多 1000 字）', reply)],
    effect: () => `${f.email || f.uid} 会在与链的「消息与反馈」里看到，不发邮件。`,
    build: () => ({ feedbackId: f.id, reply: reply.value }),
  })
}

function askTrialReset(u, limit, after) {
  ask({
    title: '重置 AI 试用', submit: '确认重置', name: 'trial-reset', after,
    effect: () => `${who(u)} 已用的 ${u.ai_trial} 次将清零，可重新免费用${limit ? ` ${limit} 次` : ''} AI。${u.ent?.pro ? '对方现在是会员，不占试用，会员到期后才用得上。' : ''}`,
    build: () => ({ uid: u.uid }),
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

function askInternal(u, after) {
  ask({
    title: u.internal ? '取消内部标记' : '标为内部账号', submit: u.internal ? '确认取消' : '确认标记', name: u.internal ? 'unmark_internal' : 'mark_internal', after,
    effect: () => u.internal ? `${who(u)} 会重新计入统计，并出现在真实用户列表里。`
      : `人数、会员和 AI 用量不再算 ${who(u)}，用户列表默认也不显示。账号本身的功能和会员都不变。`,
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
    fields: [h('label', {}, '套餐', plan), h('label', {}, '数量（最多 10 个）', count), h('label', {}, '多少天内有效', days), picks(days, [7, 30, 90, 365].map((n) => [n, `${n} 天`]))],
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

// ── 键盘 ────────────────────────────────────────────────
let stepping
/** ↑↓ 在列表里换用户；按住连续翻时只加载最后停下的那个 */
function step(d) {
  const rows = [...document.querySelectorAll('#main tr.go')]
  if (!rows.length) return
  const at = rows.findIndex((r) => r.classList.contains('on'))
  const next = rows[at < 0 ? 0 : Math.max(0, Math.min(rows.length - 1, at + d))]
  rows.forEach((r) => r.classList.toggle('on', r === next))
  next.scrollIntoView({ block: 'nearest' })
  clearTimeout(stepping)
  stepping = setTimeout(() => { if (next.isConnected && next.dataset.uid !== state.uid) openUser(next.dataset.uid) }, 150)
}
window.addEventListener('keydown', (e) => {
  if ($('confirm').open || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return
  const search = e.target.id === 'search'
  const typing = e.target.matches('input, select, textarea')
  const keys = Object.keys(pages)
  if (e.key === 'Escape' && !search && state.uid) closeUser()
  else if (e.key === 'Escape' && search && !e.target.value) e.target.blur()
  else if ((!typing || search) && (e.key === 'ArrowDown' || e.key === 'ArrowUp') && document.querySelector('#main tr.go')) step(e.key === 'ArrowDown' ? 1 : -1)
  else if (typing) return
  else if (e.key === '/') { if (state.page !== 'users') go('users'); $('search').focus(); $('search').select() }
  else if (e.key === 'r') load({ quiet: true })
  else if (keys[Number(e.key) - 1]) go(keys[Number(e.key) - 1])
  else return
  e.preventDefault()
})

/** 自动刷新：在前台、没在填东西、没选中文字时才刷，不打断操作 */
function autoRefresh() {
  if (document.hidden || $('confirm').open || document.activeElement?.matches('input, select') || String(window.getSelection())) return
  load({ quiet: true })
}
setInterval(autoRefresh, 30000)
document.addEventListener('visibilitychange', autoRefresh)

// ── 启动 ────────────────────────────────────────────────
Object.entries(pages).forEach(([key, { name }], i) => {
  $('nav').append(h('button', { type: 'button', 'data-page': key, onclick: () => go(key) }, icon(key), h('span', {}, name), h('span', { class: 'badge' }), h('kbd', {}, i + 1)))
})
const paintTheme = () => $('theme').replaceChildren(icon(document.documentElement.dataset.theme === 'dark' ? 'sun' : 'moon'))
$('theme').addEventListener('click', () => window.setAdminTheme(document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'))
document.addEventListener('themechange', paintTheme)
paintTheme()
$('refresh').addEventListener('click', () => load({ quiet: true }))
api('meta').then(({ mode, label, refund }) => {
  refundChannels = { wechat: Boolean(refund?.wechat), alipay: Boolean(refund?.alipay) }
  $('env').textContent = mode === 'demo' ? '演示数据' : '线上数据'
  $('env').title = label
  $('env').classList.toggle('demo', mode === 'demo')
  // 比首屏数据晚回来时重绘一次，让「原路退款」按钮出现
  if (refundChannels.wechat || refundChannels.alipay) changed()
}, () => {})
remember(false)
showPage()
if (state.page !== 'overview') countTodo()
if (state.uid) showUser(state.uid)
