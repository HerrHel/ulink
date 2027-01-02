/**
 * 本地管理页的全部 SQL（纯函数：参数 → SQL 文本，便于在 PGlite 里直接断言）。
 *
 * - 线上 ExecutePGSql 不支持绑定参数，所有外部输入必须经 lit() / 白名单校验再拼入。
 * - 读：统一包成单行单列 JSON 文本，线上与 PGlite 结果形态一致。
 * - 写：一条 DO 语句 = 一个事务，业务改动与 audit_log 同时提交；以 opId 去重，
 *   断网后用同一 opId 重试不会重复生效。
 * - 隐私：不查询书签 / 笔记 / 对话正文、密码、ip_hash、兑换码明文。
 */
import { healthSql } from '../continuity.mjs'
import { randomBytes, randomInt } from 'node:crypto'

export class InputError extends Error {}

const PAGE = 50
const DAY_MAX = 3660
/** 真实收款渠道（兑换码 / 手工单不算收入，也不能登记退款） */
const CASH = `('wechat','alipay')`

/** SQL 字符串字面量（依赖 standard_conforming_strings=on，线上已核对） */
export function lit(v) {
  const s = String(v)
  if (s.includes('\0')) throw new InputError('输入包含非法字符')
  return `'${s.replace(/'/g, "''")}'`
}

function id(v, name) {
  if (typeof v !== 'string' || !/^[\w-]{1,80}$/.test(v)) throw new InputError(`${name}格式不对`)
  return lit(v)
}

function int(v, min, max, name) {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new InputError(`${name}必须是 ${min}～${max} 的整数`)
  }
  return v
}

function note(v) {
  const s = typeof v === 'string' ? v.trim() : ''
  if (!s) throw new InputError('请填写原因')
  if (s.length > 200) throw new InputError('原因最多 200 字')
  return lit(s)
}

function offset(v) {
  const n = Number(v || 0)
  return int(n, 0, 1_000_000, '页码')
}

const list = (sql) => `SELECT coalesce(json_agg(t), '[]'::json)::text AS j FROM (${sql}) t`
const one = (sql) => `SELECT row_to_json(t)::text AS j FROM (${sql}) t`

/** 有效付费会员 */
const PRO = (e) =>
  `(${e}.plan_id <> 'free' AND ${e}.status IN ('active','grace') AND (${e}.expires_at IS NULL OR ${e}.expires_at > now()))`
/** 收了钱没法发货、还没处理的订单（口径见迁移 20261226000016） */
const UNFULFILLED = 'private.unfulfilled_open(o.raw_callback, o.refunded_cents)'
/** 北京时间本月起点 */
const MONTH = `(date_trunc('month', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai')`

/** 不是内部账号（口径见迁移 20261229000020） */
const REAL = (uid) => `${uid} NOT IN (SELECT uid FROM private.internal_accounts)`
/** 没有注销；账号记录要人工删除，注销后仍在 auth.users 里 */
const OPEN = 'private.uid_hash(sub) NOT IN (SELECT uid_hash FROM private.closed_accounts)'

export const reads = {
  health: () => healthSql,
  /** 转化统计：口径在数据库函数里，与手机后台同源 */
  funnel: () => 'SELECT public.admin_funnel()::text AS j',
  /** 登录用户回访：口径见迁移 20270102000001 */
  active: () => 'SELECT public.admin_active()::text AS j',

  overview: () => one(`
    SELECT
      (SELECT count(*) FROM auth.users WHERE ${REAL('sub')} AND ${OPEN}) AS users,
      (SELECT count(*) FROM auth.users WHERE created_at > now() - interval '7 days' AND ${REAL('sub')} AND ${OPEN}) AS new7,
      (SELECT count(*) FROM auth.users WHERE created_at > now() - interval '30 days' AND ${REAL('sub')} AND ${OPEN}) AS new30,
      (SELECT count(DISTINCT user_id) FROM public.bookmarks WHERE ${REAL('user_id')}) AS sync_users,
      (SELECT count(*) FROM public.entitlements e WHERE ${PRO('e')} AND ${REAL('e.user_id')}) AS pro,
      (SELECT count(*) FROM public.entitlements e WHERE ${PRO('e')} AND e.expires_at < now() + interval '7 days' AND ${REAL('e.user_id')}) AS expiring,
      (SELECT count(*) FROM public.user_security WHERE banned_until > now()) AS banned,
      (SELECT coalesce(sum(amount_cents - coalesce(refunded_cents, 0)), 0) FROM public.orders
        WHERE channel IN ${CASH} AND status IN ('paid','refunded')) AS income_total,
      (SELECT coalesce(sum(amount_cents - coalesce(refunded_cents, 0)), 0) FROM public.orders
        WHERE channel IN ${CASH} AND status IN ('paid','refunded') AND paid_at >= ${MONTH}) AS income_month,
      (SELECT coalesce(sum(amount), 0) FROM public.usage_ledger
        WHERE metric = 'ai.tokens.monthly' AND created_at >= ${MONTH} AND ${REAL('user_id')}) AS ai_tokens_month,
      (SELECT count(*) FROM auth.users u JOIN private.internal_accounts i ON i.uid = u.sub) AS internal,
      (SELECT count(*) FROM auth.users u JOIN private.closed_accounts c ON c.uid_hash = private.uid_hash(u.sub)) AS closed,
      (SELECT count(*) FROM public.feedback_messages WHERE created_at > now() - interval '7 days') AS feedback7,
      (SELECT count(*) FROM public.error_logs WHERE created_at > now() - interval '1 day') AS errors1,
      (SELECT count(*) FROM public.orders o WHERE ${UNFULFILLED}) AS unfulfilled,
      (SELECT count(*) FROM private.stuck_orders()) AS uncertain,
      (SELECT ran_at FROM private.billing_job) AS reconcile_at`),

  users: ({ q = '', filter = 'all', offset: off } = {}) => {
    const where = []
    const s = String(q).trim().slice(0, 120)
    if (s) {
      const like = lit(`%${s.replace(/[\\%_]/g, '\\$&')}%`)
      where.push(`(u.email ILIKE ${like} OR u.sub = ${lit(s)})`)
    }
    if (filter === 'pro') where.push(PRO('e'))
    else if (filter === 'banned') where.push('s.banned_until > now()')
    else if (filter === 'internal') where.push('i.uid IS NOT NULL')
    else if (filter === 'closed') where.push('c.uid_hash IS NOT NULL')
    else if (filter !== 'all') throw new InputError('筛选条件不对')
    // 真实用户与会员列表不含内部与已注销账号；搜索和封禁名单照样能看到
    if (!s && (filter === 'all' || filter === 'pro')) where.push('i.uid IS NULL AND c.uid_hash IS NULL')
    return list(`
      SELECT u.sub AS uid, u.email, u.created_at, e.plan_id, e.expires_at,
             coalesce(${PRO('e')}, false) AS pro,
             CASE WHEN s.banned_until > now() THEN s.banned_until END AS banned_until,
             (SELECT count(*) FROM public.bookmarks b WHERE b.user_id = u.sub AND b.deleted_at IS NULL) AS bookmarks,
             (SELECT max(b.updated_at) FROM public.bookmarks b WHERE b.user_id = u.sub) AS last_sync,
             i.uid IS NOT NULL AS internal, c.closed_at
        FROM auth.users u
        LEFT JOIN public.entitlements e ON e.user_id = u.sub
        LEFT JOIN public.user_security s ON s.user_id = u.sub
        LEFT JOIN private.internal_accounts i ON i.uid = u.sub
        LEFT JOIN private.closed_accounts c ON c.uid_hash = private.uid_hash(u.sub)
       ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
       ORDER BY u.created_at DESC NULLS LAST, u.sub
       LIMIT ${PAGE + 1} OFFSET ${offset(off)}`)
  },

  user: ({ uid }) => {
    const u = id(uid, '用户 ID')
    return one(`
      SELECT u.sub AS uid, u.email, u.created_at,
        EXISTS (SELECT 1 FROM private.internal_accounts WHERE uid = ${u}) AS internal,
        (SELECT closed_at FROM private.closed_accounts WHERE uid_hash = private.uid_hash(${u})) AS closed_at,
        (SELECT row_to_json(x) FROM (SELECT e.plan_id, p.name AS plan_name, e.status, e.source, e.started_at, e.expires_at,
            ${PRO('e')} AS pro FROM public.entitlements e LEFT JOIN public.plans p ON p.id = e.plan_id WHERE e.user_id = ${u}) x) AS ent,
        (SELECT banned_until FROM public.user_security WHERE user_id = ${u} AND banned_until > now()) AS banned_until,
        (SELECT count(*) FROM public.bookmarks WHERE user_id = ${u} AND deleted_at IS NULL) AS bookmarks,
        (SELECT count(*) FROM public.sibling_groups WHERE user_id = ${u} AND deleted_at IS NULL) AS groups,
        (SELECT count(*) FROM public.sibling_groups WHERE user_id = ${u} AND deleted_at IS NULL AND is_public) AS public_groups,
        (SELECT coalesce(max(used), 0) FROM public.ai_trial_usage WHERE user_id = ${u}) AS ai_trial,
        (SELECT coalesce(json_agg(x), '[]'::json) FROM (SELECT metric, sum(amount) AS amount FROM public.usage_ledger
            WHERE user_id = ${u} AND created_at >= ${MONTH} GROUP BY metric ORDER BY metric) x) AS usage,
        (SELECT coalesce(json_agg(x), '[]'::json) FROM (SELECT id, plan_id, amount_cents, coalesce(refunded_cents, 0) AS refunded_cents,
            channel, status, created_at, paid_at FROM public.orders WHERE user_id = ${u} ORDER BY created_at DESC LIMIT 20) x) AS orders,
        (SELECT coalesce(json_agg(x), '[]'::json) FROM (SELECT created_at, action, detail->>'note' AS note FROM public.audit_log
            WHERE uid = ${u} ORDER BY id DESC LIMIT 20) x) AS audit
      FROM auth.users u WHERE u.sub = ${u}`)
  },

  // 未兑换的兑换码也存在 orders 里，列表排除它们
  orders: ({ filter = 'all', offset: off } = {}) => list(`
    SELECT o.id, o.user_id AS uid, u.email, o.plan_id, o.amount_cents, coalesce(o.refunded_cents, 0) AS refunded_cents,
           o.channel, o.status, o.created_at, o.paid_at,
           CASE WHEN ${UNFULFILLED} THEN o.raw_callback->'unfulfilled' END AS unfulfilled
      FROM public.orders o LEFT JOIN auth.users u ON u.sub = o.user_id
     WHERE NOT (o.channel = 'redeem' AND o.status = 'pending')${filter === 'unfulfilled' ? ` AND ${UNFULFILLED}` : ''}
     ORDER BY o.created_at DESC, o.id LIMIT ${PAGE + 1} OFFSET ${offset(off)}`),

  /** 与手机后台同一个数据库函数 */
  feedback: ({ offset: off } = {}) => `SELECT public.admin_feedback(${offset(off)})::text AS j`,

  feedback_image: ({ id, n }) => {
    if (!/^[0-9a-f-]{36}$/.test(id || '') || !/^[1-3]$/.test(n || '')) throw new InputError('参数不对')
    return `SELECT public.admin_feedback_image('${id}', ${n})::text AS j`
  },

  errors: () => list(`
    SELECT message, component, count(*) AS times, count(DISTINCT user_id) AS users, max(created_at) AS last_at
      FROM public.error_logs WHERE created_at > now() - interval '7 days'
     GROUP BY message, component ORDER BY count(*) DESC, max(created_at) DESC LIMIT ${PAGE}`),

  ops: ({ offset: off } = {}) => list(`
    SELECT a.id, a.created_at, a.action, a.uid, u.email, a.object_id, a.detail
      FROM public.audit_log a LEFT JOIN auth.users u ON u.sub = a.uid
     WHERE a.action LIKE 'admin\\_%' ORDER BY a.id DESC LIMIT ${PAGE + 1} OFFSET ${offset(off)}`),

  /** 兑换码只给后四位；与手机后台同一个数据库函数 */
  codes: ({ offset: off } = {}) => `SELECT public.admin_codes(${offset(off)})::text AS j`,
}

/** 用户诊断取数（与手机后台同源）；异常判断与设备归类由服务端调 admin-core 完成 */
export const diagReads = {
  diag: (uid) => `SELECT public.admin_diag(${id(uid, '用户 ID')})::text AS j`,
  devices: (uid) => `SELECT public.admin_devices(${id(uid, '用户 ID')})::text AS j`,
  active: (uid) => `SELECT public.admin_active(${id(uid, '用户 ID')})::text AS j`,
}

/** 刚创建的兑换码明文：只在创建成功的那次响应里返回 */
export const createdCodes = (opId) => `SELECT (public.admin_op_result(${id(opId, '操作编号')})->'codes')::text AS j`

const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'
const newCode = () => Array.from({ length: 8 }, () => CODE_CHARS[randomInt(CODE_CHARS.length)]).join('')

/** 组装写操作：去重 → 业务语句 → 审计，同一事务 */
function write(opId, action, vars, body) {
  const op = id(opId, '操作编号')
  if (opId.length < 16) throw new InputError('操作编号格式不对')
  const tag = `$adm_${randomBytes(8).toString('hex')}$`
  return `DO ${tag}
DECLARE
  v_uid text; v_object text; v_type text := 'account'; v_detail jsonb := '{}'::jsonb;
  ${vars}
BEGIN
  PERFORM pg_advisory_xact_lock(hashtext('admin-op:' || ${op}));
  IF EXISTS (SELECT 1 FROM public.audit_log WHERE action LIKE 'admin\\_%' AND detail->>'op_id' = ${op}) THEN RETURN; END IF;
  ${body}
  PERFORM public.fn_audit_write('${action}', v_uid, v_type, v_object, NULL, v_detail || jsonb_build_object('op_id', ${op}));
END ${tag}`
}

const requireUser = (u) => `v_uid := ${u}; v_object := v_uid;
  IF NOT EXISTS (SELECT 1 FROM auth.users WHERE sub = v_uid) THEN RAISE EXCEPTION 'admin_user_not_found'; END IF;`

/** 注销后不能再写入会员、内部标记。先拿账号锁：与 purge_user_data 的独占锁配对，注销进行中就等它提交 */
const requireOpenUser = (u) => `${requireUser(u)}
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('account:' || v_uid, 0));
  IF EXISTS (SELECT 1 FROM private.closed_accounts WHERE uid_hash = private.uid_hash(v_uid)) THEN RAISE EXCEPTION 'admin_account_closed'; END IF;`

export const writes = {
  /** 站内回信：与手机后台同一个数据库函数，拒绝原因转成异常 */
  reply: ({ feedbackId, reply }, opId) => {
    const text = typeof reply === 'string' ? reply.trim() : ''
    if (!text) throw new InputError('请填写回信内容')
    if (text.length > 1000) throw new InputError('回信最多 1000 字')
    if (typeof feedbackId !== 'string' || !/^[0-9a-f-]{36}$/.test(feedbackId)) throw new InputError('反馈编号格式不对')
    const tag = `$adm_${randomBytes(8).toString('hex')}$`
    return `DO ${tag}
DECLARE v jsonb;
BEGIN
  v := public.admin_reply_feedback('local-admin', ${id(opId, '操作编号')}, ${lit(feedbackId)}::uuid, ${lit(text)}, 'local');
  IF (v->>'ok')::boolean IS NOT TRUE THEN RAISE EXCEPTION '%', 'admin_' || (v->>'reason'); END IF;
END ${tag}`
  },

  /** 延长会员：未到期从到期日往后加，已到期 / 从未开通从现在算 */
  grant: ({ uid, days, note: n }, opId) => {
    const u = id(uid, '用户 ID')
    const d = int(days, 1, DAY_MAX, '天数')
    const reason = note(n)
    return write(opId, 'admin_grant', 'v_e public.entitlements%ROWTYPE; v_until timestamptz;', `${requireOpenUser(u)}
  SELECT * INTO v_e FROM public.entitlements WHERE user_id = v_uid FOR UPDATE;
  IF FOUND AND ${PRO('v_e')} THEN
    IF v_e.expires_at IS NULL THEN RAISE EXCEPTION 'admin_already_permanent'; END IF;
    v_until := v_e.expires_at + interval '${d} days';
    UPDATE public.entitlements SET expires_at = v_until, updated_at = now() WHERE user_id = v_uid;
  ELSE
    v_until := now() + interval '${d} days';
    INSERT INTO public.entitlements (user_id, plan_id, status, source, started_at, expires_at, updated_at)
    VALUES (v_uid, 'plus_monthly', 'active', 'manual', now(), v_until, now())
    ON CONFLICT (user_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'active', source = 'manual',
      started_at = now(), expires_at = EXCLUDED.expires_at, updated_at = now();
  END IF;
  v_detail := jsonb_build_object('days', ${d}, 'expires_at', v_until, 'note', ${reason});`)
  },

  /** 封禁：days 为 null 表示长期 */
  ban: ({ uid, days, note: n }, opId) => {
    const u = id(uid, '用户 ID')
    const span = days === null ? `interval '100 years'` : `interval '${int(days, 1, DAY_MAX, '天数')} days'`
    const reason = note(n)
    return write(opId, 'admin_ban', 'v_until timestamptz;', `${requireUser(u)}
  v_until := now() + ${span};
  INSERT INTO public.user_security (user_id, banned_until) VALUES (v_uid, v_until)
  ON CONFLICT (user_id) DO UPDATE SET banned_until = EXCLUDED.banned_until;
  v_detail := jsonb_build_object('banned_until', v_until, 'permanent', ${days === null}, 'note', ${reason});`)
  },

  unban: ({ uid, note: n }, opId) => {
    const u = id(uid, '用户 ID')
    const reason = note(n)
    return write(opId, 'admin_unban', '', `${requireUser(u)}
  UPDATE public.user_security SET banned_until = NULL WHERE user_id = v_uid AND banned_until > now();
  IF NOT FOUND THEN RAISE EXCEPTION 'admin_not_banned'; END IF;
  v_detail := jsonb_build_object('note', ${reason});`)
  },

  /** 内部账号：只影响后台统计，不影响账号本身 */
  mark_internal: ({ uid, note: n }, opId) => {
    const u = id(uid, '用户 ID')
    const reason = note(n)
    return write(opId, 'admin_mark_internal', '', `${requireOpenUser(u)}
  INSERT INTO private.internal_accounts (uid) VALUES (v_uid) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RAISE EXCEPTION 'admin_already_internal'; END IF;
  v_detail := jsonb_build_object('note', ${reason});`)
  },
  unmark_internal: ({ uid, note: n }, opId) => {
    const u = id(uid, '用户 ID')
    const reason = note(n)
    return write(opId, 'admin_unmark_internal', '', `${requireUser(u)}
  DELETE FROM private.internal_accounts WHERE uid = v_uid;
  IF NOT FOUND THEN RAISE EXCEPTION 'admin_not_internal'; END IF;
  v_detail := jsonb_build_object('note', ${reason});`)
  },

  /** 重置 AI 试用：已用次数归零；上限不变，老账号的保底次数保留 */
  'trial-reset': ({ uid, note: n }, opId) => {
    const u = id(uid, '用户 ID')
    const reason = note(n)
    return write(opId, 'admin_trial_reset', 'v_used integer;', `${requireUser(u)}
  -- 注销后又登录、还没用过 AI 的账号，已用次数在 ai_trial_kept 里：先接回来，免得下次扣次时又带出旧次数
  INSERT INTO public.ai_trial_usage (user_id, used, limit_floor)
  SELECT v_uid, k.used, k.limit_floor FROM private.ai_trial_kept k WHERE k.uid_hash = private.uid_hash(v_uid)
  ON CONFLICT (user_id) DO NOTHING;
  SELECT used INTO v_used FROM public.ai_trial_usage WHERE user_id = v_uid FOR UPDATE;
  IF coalesce(v_used, 0) = 0 THEN RAISE EXCEPTION 'admin_trial_unused'; END IF;
  UPDATE public.ai_trial_usage SET used = 0, updated_at = now() WHERE user_id = v_uid;
  v_detail := jsonb_build_object('used', v_used, 'limit', public._ai_trial_limit(v_uid), 'note', ${reason});`)
  },

  /** 创建兑换码：码在本机生成；重试时按编号去重，返回第一次生成的那批 */
  codes: ({ plan, count, days, note: n }, opId) => {
    const p = id(plan, '套餐')
    const d = int(days, 1, 365, '有效期')
    const codes = new Set()
    for (const size = int(count, 1, 10, '数量'); codes.size < size;) codes.add(newCode())
    const reason = note(n)
    return write(opId, 'admin_codes', 'v_ids jsonb; v_until timestamptz;', `v_type := 'order';
  IF NOT EXISTS (SELECT 1 FROM public.plans WHERE id = ${p} AND active AND id <> 'free' AND period_days > 0) THEN RAISE EXCEPTION 'admin_plan_inactive'; END IF;
  v_until := now() + interval '${d} days';
  WITH ins AS (
    INSERT INTO public.orders (id, user_id, plan_id, amount_cents, currency, channel, status, idempotency_key, expires_at)
    SELECT gen_random_uuid()::text, 'unassigned', ${p}, 0, 'CNY', 'redeem', 'pending', c, v_until FROM unnest(ARRAY[${[...codes].map(lit).join(',')}]) c
    RETURNING id)
  SELECT jsonb_agg(id) INTO v_ids FROM ins;
  v_detail := jsonb_build_object('plan_id', ${p}, 'count', ${codes.size}, 'expires_at', v_until, 'order_ids', v_ids, 'note', ${reason});`)
  },

  /** 作废兑换码：已被使用的不会受影响 */
  void: ({ orderId, note: n }, opId) => {
    const o = id(orderId, '兑换码编号')
    const reason = note(n)
    return write(opId, 'admin_void', '', `v_type := 'order'; v_object := ${o};
  UPDATE public.orders SET status = 'failed' WHERE id = v_object AND channel = 'redeem' AND status = 'pending';
  IF NOT FOUND THEN RAISE EXCEPTION 'admin_code_not_pending'; END IF;
  v_detail := jsonb_build_object('note', ${reason});`)
  },

  /** 异常收款处理完做标记：不动订单状态与会员 */
  resolve: ({ orderId, note: n }, opId) => {
    const o = id(orderId, '订单号')
    const reason = note(n)
    return write(opId, 'admin_resolve', '', `v_type := 'order'; v_object := ${o};
  UPDATE public.orders o SET raw_callback = jsonb_set(o.raw_callback, '{unfulfilled,resolved_at}', to_jsonb(now()))
   WHERE o.id = v_object AND ${UNFULFILLED}
  RETURNING o.user_id, jsonb_build_object('reason', o.raw_callback #>> '{unfulfilled,reason}', 'note', ${reason}) INTO v_uid, v_detail;
  IF NOT FOUND THEN RAISE EXCEPTION 'admin_not_unfulfilled'; END IF;`)
  },

  /** 登记退款：不发起渠道退款，只留痕；全额时由 mark_order_refunded 扣掉该订单的天数 */
  // channel 只由服务端在渠道退款成功后传入（退款单号，便于对账），页面提交的内容进不来
  refund: ({ orderId, cents, note: n }, opId, channel) => {
    const ref = channel ? ` || jsonb_build_object('out_refund_no', ${lit(channel.outRefundNo)}, 'refund_id', ${lit(channel.refundId || '')})` : ''
    const o = id(orderId, '订单号')
    const c = int(cents, 1, 100_000_000, '退款金额（分）')
    const reason = note(n)
    return write(opId, 'admin_refund', 'v_r jsonb;', `v_type := 'order'; v_object := ${o};
  SELECT user_id INTO v_uid FROM public.orders WHERE id = v_object AND channel IN ${CASH};
  IF NOT FOUND THEN RAISE EXCEPTION 'admin_order_not_found'; END IF;
  v_r := public.mark_order_refunded(v_object, ${c}, jsonb_build_object('operator', 'admin', 'note', ${reason})${ref});
  IF (v_r->>'ok')::boolean IS NOT TRUE THEN RAISE EXCEPTION 'admin_refund_%', v_r->>'reason'; END IF;
  v_detail := v_r || jsonb_build_object('cents', ${c}, 'note', ${reason})${ref};`)
  },
}

/** 原路退款前读取订单（仅供服务端内部使用，不放进 reads 暴露给 GET） */
export const refundTarget = (orderId) => one(`
  SELECT o.id, o.user_id AS uid, o.channel, o.status, o.amount_cents,
         coalesce(o.refunded_cents, 0) AS refunded_cents, o.channel_order_id
    FROM public.orders o WHERE o.id = ${id(orderId, '订单号')}`)

/** 写完按编号读回结果：读到才算成功 */
export const opResult = (opId) =>
  one(`SELECT action, uid, detail FROM public.audit_log WHERE action LIKE 'admin\\_%' AND detail->>'op_id' = ${id(opId, '操作编号')} LIMIT 1`)

const REASONS = {
  admin_feedback_no_account: '这条反馈没有关联账号，或对方已注销，不能站内回信',
  admin_user_not_found: '找不到这个用户',
  admin_account_closed: '这个账号已注销，不能再操作',
  admin_already_permanent: '该用户已是永久会员，无需延长',
  admin_trial_unused: '该用户还没用过试用次数，无需重置',
  admin_not_banned: '该用户当前没有被封禁',
  admin_already_internal: '这个账号已经是内部账号',
  admin_not_internal: '这个账号没有标为内部账号',
  admin_order_not_found: '找不到这笔微信 / 支付宝订单',
  admin_not_unfulfilled: '这笔收款已经处理过了',
  admin_plan_inactive: '这个套餐已停用',
  admin_code_not_pending: '这个兑换码已被使用、已作废或已过期',
  admin_refund_not_paid: '这笔订单不是已支付状态',
  admin_refund_invalid_refund_amount: '退款金额不对',
  admin_refund_refund_pending: '这笔订单的原路退款还没确认结果，请先再点一次「原路退款」核对。确实要登记部分退款，请过 24 小时再操作',
  admin_refund_refund_exceeds_order: '累计退款超过了订单金额',
}

/** 数据库报错 → 中文说明；不认识的返回 null */
export function explain(message) {
  const m = /admin_[a-z_]+/.exec(String(message))
  return (m && REASONS[m[0]]) || null
}

export const PAGE_SIZE = PAGE
