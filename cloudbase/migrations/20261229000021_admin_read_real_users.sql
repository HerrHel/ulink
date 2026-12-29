-- 后台取数：内部与已注销账号不算现有用户（口径见 20261229000020）
BEGIN;

CREATE OR REPLACE FUNCTION public.admin_read(
  p_view text, p_q text DEFAULT '', p_filter text DEFAULT 'all', p_offset integer DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_month timestamptz := date_trunc('month', now() AT TIME ZONE 'Asia/Shanghai') AT TIME ZONE 'Asia/Shanghai';
  v_q     text := left(btrim(coalesce(p_q, '')), 120);
  v_off   integer := greatest(0, least(coalesce(p_offset, 0), 1000000));
BEGIN
  IF p_view = 'overview' THEN
    RETURN (SELECT to_jsonb(t) FROM (SELECT
      (SELECT count(*) FROM auth.users WHERE sub NOT IN (SELECT uid FROM private.internal_accounts) AND private.uid_hash(sub) NOT IN (SELECT uid_hash FROM private.closed_accounts)) AS users,
      (SELECT count(*) FROM auth.users WHERE created_at > now() - interval '7 days' AND sub NOT IN (SELECT uid FROM private.internal_accounts) AND private.uid_hash(sub) NOT IN (SELECT uid_hash FROM private.closed_accounts)) AS new7,
      (SELECT count(*) FROM auth.users WHERE created_at > now() - interval '30 days' AND sub NOT IN (SELECT uid FROM private.internal_accounts) AND private.uid_hash(sub) NOT IN (SELECT uid_hash FROM private.closed_accounts)) AS new30,
      (SELECT count(DISTINCT user_id) FROM bookmarks WHERE user_id NOT IN (SELECT uid FROM private.internal_accounts)) AS sync_users,
      (SELECT count(*) FROM entitlements WHERE plan_id <> 'free' AND status IN ('active','grace')
          AND (expires_at IS NULL OR expires_at > now()) AND user_id NOT IN (SELECT uid FROM private.internal_accounts)) AS pro,
      (SELECT count(*) FROM entitlements WHERE plan_id <> 'free' AND status IN ('active','grace')
          AND expires_at > now() AND expires_at < now() + interval '7 days' AND user_id NOT IN (SELECT uid FROM private.internal_accounts)) AS expiring,
      (SELECT count(*) FROM user_security WHERE banned_until > now()) AS banned,
      (SELECT coalesce(sum(amount_cents - coalesce(refunded_cents, 0)), 0) FROM orders
        WHERE channel IN ('wechat','alipay') AND status IN ('paid','refunded')) AS income_total,
      (SELECT coalesce(sum(amount_cents - coalesce(refunded_cents, 0)), 0) FROM orders
        WHERE channel IN ('wechat','alipay') AND status IN ('paid','refunded') AND paid_at >= v_month) AS income_month,
      (SELECT coalesce(sum(amount), 0) FROM usage_ledger
        WHERE metric = 'ai.tokens.monthly' AND created_at >= v_month AND user_id NOT IN (SELECT uid FROM private.internal_accounts)) AS ai_tokens_month,
      (SELECT count(*) FROM auth.users u JOIN private.internal_accounts i ON i.uid = u.sub) AS internal,
      (SELECT count(*) FROM auth.users u JOIN private.closed_accounts c ON c.uid_hash = private.uid_hash(u.sub)) AS closed,
      (SELECT count(*) FROM feedback_messages WHERE created_at > now() - interval '7 days') AS feedback7,
      (SELECT count(*) FROM error_logs WHERE created_at > now() - interval '1 day') AS errors1,
      (SELECT count(*) FROM orders WHERE private.unfulfilled_open(raw_callback, refunded_cents)) AS unfulfilled,
      (SELECT count(*) FROM private.stuck_orders()) AS uncertain,
      (SELECT ran_at FROM private.billing_job) AS reconcile_at) t);

  ELSIF p_view = 'users' THEN
    RETURN (SELECT coalesce(jsonb_agg(t), '[]'::jsonb) FROM (
      SELECT u.sub AS uid, u.email, u.created_at, e.plan_id, e.expires_at,
             coalesce(e.plan_id <> 'free' AND e.status IN ('active','grace')
               AND (e.expires_at IS NULL OR e.expires_at > now()), false) AS pro,
             CASE WHEN s.banned_until > now() THEN s.banned_until END AS banned_until,
             (SELECT count(*) FROM bookmarks b WHERE b.user_id = u.sub AND b.deleted_at IS NULL) AS bookmarks,
             (SELECT max(b.updated_at) FROM bookmarks b WHERE b.user_id = u.sub) AS last_sync,
             i.uid IS NOT NULL AS internal, c.closed_at
        FROM auth.users u
        LEFT JOIN entitlements e ON e.user_id = u.sub
        LEFT JOIN user_security s ON s.user_id = u.sub
        LEFT JOIN private.internal_accounts i ON i.uid = u.sub
        LEFT JOIN private.closed_accounts c ON c.uid_hash = private.uid_hash(u.sub)
       WHERE (v_q = '' OR u.sub = v_q OR position(lower(v_q) IN lower(u.email)) > 0)
         AND CASE p_filter
               WHEN 'pro' THEN e.plan_id <> 'free' AND e.status IN ('active','grace')
                               AND (e.expires_at IS NULL OR e.expires_at > now())
               WHEN 'banned' THEN s.banned_until > now()
               WHEN 'internal' THEN i.uid IS NOT NULL
               WHEN 'closed' THEN c.uid_hash IS NOT NULL
               ELSE true END
         -- 真实用户与会员列表不含内部与已注销账号；搜索和封禁名单照样能看到
         AND (v_q <> '' OR p_filter IN ('banned', 'internal', 'closed') OR (i.uid IS NULL AND c.uid_hash IS NULL))
       ORDER BY u.created_at DESC NULLS LAST, u.sub LIMIT 51 OFFSET v_off) t);

  ELSIF p_view = 'user' THEN
    RETURN (SELECT to_jsonb(t) FROM (
      SELECT u.sub AS uid, u.email, u.created_at,
        EXISTS (SELECT 1 FROM private.internal_accounts WHERE uid = u.sub) AS internal,
        (SELECT closed_at FROM private.closed_accounts WHERE uid_hash = private.uid_hash(u.sub)) AS closed_at,
        (SELECT to_jsonb(x) FROM (SELECT e.plan_id, p.name AS plan_name, e.status, e.source, e.started_at, e.expires_at,
            (e.plan_id <> 'free' AND e.status IN ('active','grace') AND (e.expires_at IS NULL OR e.expires_at > now())) AS pro
            FROM entitlements e LEFT JOIN plans p ON p.id = e.plan_id WHERE e.user_id = u.sub) x) AS ent,
        (SELECT banned_until FROM user_security WHERE user_id = u.sub AND banned_until > now()) AS banned_until,
        (SELECT count(*) FROM bookmarks WHERE user_id = u.sub AND deleted_at IS NULL) AS bookmarks,
        (SELECT count(*) FROM sibling_groups WHERE user_id = u.sub AND deleted_at IS NULL) AS groups,
        (SELECT count(*) FROM sibling_groups WHERE user_id = u.sub AND deleted_at IS NULL AND is_public) AS public_groups,
        (SELECT coalesce(max(used), 0) FROM ai_trial_usage WHERE user_id = u.sub) AS ai_trial,
        (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (SELECT metric, sum(amount) AS amount FROM usage_ledger
            WHERE user_id = u.sub AND created_at >= v_month GROUP BY metric ORDER BY metric) x) AS usage,
        (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (SELECT id, plan_id, amount_cents,
            coalesce(refunded_cents, 0) AS refunded_cents, channel, status, created_at, paid_at
            FROM orders WHERE user_id = u.sub ORDER BY created_at DESC LIMIT 20) x) AS orders,
        (SELECT coalesce(jsonb_agg(x), '[]'::jsonb) FROM (SELECT created_at, action, detail->>'note' AS note FROM audit_log
            WHERE uid = u.sub ORDER BY id DESC LIMIT 20) x) AS audit
      FROM auth.users u WHERE u.sub = v_q) t);

  ELSIF p_view = 'orders' THEN
    -- 未兑换的兑换码也存在 orders 里，排除它们
    RETURN (SELECT coalesce(jsonb_agg(t), '[]'::jsonb) FROM (
      SELECT o.id, o.user_id AS uid, u.email, o.plan_id, o.amount_cents, coalesce(o.refunded_cents, 0) AS refunded_cents,
             o.channel, o.status, o.created_at, o.paid_at,
             CASE WHEN private.unfulfilled_open(o.raw_callback, o.refunded_cents) THEN o.raw_callback->'unfulfilled' END AS unfulfilled
        FROM orders o LEFT JOIN auth.users u ON u.sub = o.user_id
       WHERE NOT (o.channel = 'redeem' AND o.status = 'pending')
         AND (p_filter <> 'unfulfilled' OR private.unfulfilled_open(o.raw_callback, o.refunded_cents))
       ORDER BY o.created_at DESC, o.id LIMIT 51 OFFSET v_off) t);

  ELSIF p_view = 'feedback' THEN
    RETURN (SELECT coalesce(jsonb_agg(t), '[]'::jsonb) FROM (
      SELECT id, created_at, message, contact, app_version, mail_sent FROM feedback_messages
       ORDER BY created_at DESC, id LIMIT 51 OFFSET v_off) t);

  ELSIF p_view = 'errors' THEN
    RETURN (SELECT coalesce(jsonb_agg(t), '[]'::jsonb) FROM (
      SELECT message, component, count(*) AS times, count(DISTINCT user_id) AS users, max(created_at) AS last_at
        FROM error_logs WHERE created_at > now() - interval '7 days'
       GROUP BY message, component ORDER BY count(*) DESC, max(created_at) DESC LIMIT 50) t);
  END IF;

  RAISE EXCEPTION 'admin_read_unknown_view';
END;
$$;

REVOKE ALL ON FUNCTION public.admin_read(text, text, text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_read(text, text, text, integer) TO service_role;

COMMIT;

SELECT pg_notify('pgrst', 'reload schema');
