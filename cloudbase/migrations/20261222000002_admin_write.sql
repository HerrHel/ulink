-- 线上管理后台（admin-console 云函数）的写操作与兑换码列表。
--
-- 只开放固定几种操作，上限在库内执行；业务改动与 audit_log 同一事务提交，按操作编号去重。
-- 调用前由云函数校验会话 + 一次性动态码（cloudbase/_shared/admin-core.ts）。
-- 会员 / 封禁 / 退款口径与本机管理页 scripts/admin/queries.mjs 的 writes 一致。
-- 上限（滚动 24 小时）：全部操作 30 次；兑换码 30 个，单次 10 个，必须有有效期。

BEGIN;

-- ── 1. 按操作编号查结果：断网后核对，不重复执行 ─────────────────
CREATE OR REPLACE FUNCTION public.admin_op_result(p_op_id text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT jsonb_build_object(
      'ok', true, 'action', a.action, 'email', u.email, 'detail', a.detail - 'order_ids',
      -- 审计里只记订单号，兑换码明文从 orders 现查
      'codes', CASE WHEN a.action = 'admin_codes' THEN (
        SELECT jsonb_agg(o.idempotency_key ORDER BY o.idempotency_key) FROM orders o
         WHERE o.id IN (SELECT jsonb_array_elements_text(a.detail->'order_ids'))) END)
    FROM audit_log a LEFT JOIN auth.users u ON u.sub = a.uid
   WHERE a.created_at > now() - interval '1 day'
     AND a.action LIKE 'admin\_%' AND a.detail->>'op_id' = p_op_id
   LIMIT 1;
$$;

-- ── 2. 写操作唯一入口：业务拒绝返回 {ok:false, reason}，此时没有任何改动 ──
CREATE OR REPLACE FUNCTION public.admin_write(p_actor text, p_op_id text, p_op text, p_args jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_done   jsonb;
  v_uid    text := p_args->>'uid';
  v_object text := p_args->>'uid';
  v_type   text := 'account';
  v_note   text := btrim(coalesce(p_args->>'note', ''));
  v_days   integer := (p_args->>'days')::integer;
  v_detail jsonb := '{}'::jsonb;
  v_until  timestamptz;
  v_e      entitlements%ROWTYPE;
  v_r      jsonb;
  v_ids    jsonb;
  v_count  integer;
BEGIN
  IF length(coalesce(p_op_id, '')) < 16 OR length(coalesce(p_actor, '')) = 0
     OR v_note = '' OR length(v_note) > 200 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
  END IF;

  -- 全局串行：去重与每日上限都不会被并发绕过
  PERFORM pg_advisory_xact_lock(hashtext('admin-write'));
  v_done := admin_op_result(p_op_id);
  IF v_done IS NOT NULL THEN RETURN v_done; END IF;

  IF (SELECT count(*) FROM audit_log WHERE created_at > now() - interval '1 day'
        AND action LIKE 'admin\_%' AND detail->>'via' = 'online') >= 30 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'daily_limit');
  END IF;

  IF p_op IN ('grant', 'ban', 'unban')
     AND NOT EXISTS (SELECT 1 FROM auth.users WHERE sub = v_uid) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'user_not_found');
  END IF;

  IF p_op = 'grant' THEN
    IF v_days IS NULL OR v_days NOT BETWEEN 1 AND 366 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
    END IF;
    -- 未到期从到期日往后加，已到期 / 从未开通从现在算
    SELECT * INTO v_e FROM entitlements WHERE user_id = v_uid FOR UPDATE;
    IF FOUND AND v_e.plan_id <> 'free' AND v_e.status IN ('active','grace')
       AND (v_e.expires_at IS NULL OR v_e.expires_at > now()) THEN
      IF v_e.expires_at IS NULL THEN
        RETURN jsonb_build_object('ok', false, 'reason', 'already_permanent');
      END IF;
      v_until := v_e.expires_at + make_interval(days => v_days);
      UPDATE entitlements SET expires_at = v_until, updated_at = now() WHERE user_id = v_uid;
    ELSE
      v_until := now() + make_interval(days => v_days);
      INSERT INTO entitlements (user_id, plan_id, status, source, started_at, expires_at, updated_at)
      VALUES (v_uid, 'plus_monthly', 'active', 'manual', now(), v_until, now())
      ON CONFLICT (user_id) DO UPDATE SET plan_id = EXCLUDED.plan_id, status = 'active', source = 'manual',
        started_at = now(), expires_at = EXCLUDED.expires_at, updated_at = now();
    END IF;
    v_detail := jsonb_build_object('days', v_days, 'expires_at', v_until);

  ELSIF p_op = 'ban' THEN
    -- days 为 null 表示长期
    IF v_days NOT BETWEEN 1 AND 3650 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
    END IF;
    IF v_uid = p_actor THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'self_ban');
    END IF;
    v_until := now() + CASE WHEN v_days IS NULL THEN interval '100 years' ELSE make_interval(days => v_days) END;
    INSERT INTO user_security (user_id, banned_until) VALUES (v_uid, v_until)
    ON CONFLICT (user_id) DO UPDATE SET banned_until = EXCLUDED.banned_until;
    v_detail := jsonb_build_object('banned_until', v_until, 'permanent', v_days IS NULL);

  ELSIF p_op = 'unban' THEN
    UPDATE user_security SET banned_until = NULL WHERE user_id = v_uid AND banned_until > now();
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'not_banned');
    END IF;

  ELSIF p_op = 'refund' THEN
    -- 只登记，不打款；全额时由 mark_order_refunded 终止会员
    v_type := 'order';
    v_object := p_args->>'orderId';
    SELECT user_id INTO v_uid FROM orders WHERE id = v_object AND channel IN ('wechat','alipay');
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'order_not_found');
    END IF;
    v_r := mark_order_refunded(v_object, (p_args->>'cents')::integer,
             jsonb_build_object('operator', 'admin', 'note', v_note));
    IF (v_r->>'ok')::boolean IS NOT TRUE THEN RETURN v_r; END IF;
    v_detail := v_r || jsonb_build_object('cents', (p_args->>'cents')::integer);

  ELSIF p_op = 'codes' THEN
    v_type := 'order';
    v_uid := p_actor;
    v_object := NULL;
    IF jsonb_typeof(p_args->'codes') IS DISTINCT FROM 'array' OR v_days IS NULL OR v_days NOT BETWEEN 1 AND 365 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
    END IF;
    v_count := jsonb_array_length(p_args->'codes');
    IF v_count NOT BETWEEN 1 AND 10 OR EXISTS (
      SELECT 1 FROM jsonb_array_elements_text(p_args->'codes') c WHERE c !~ '^[A-HJ-NP-Z2-9]{8}$') THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
    END IF;
    IF NOT EXISTS (SELECT 1 FROM plans WHERE id = p_args->>'plan' AND active AND id <> 'free' AND period_days > 0) THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'plan_inactive');
    END IF;
    IF v_count + (SELECT coalesce(sum((detail->>'count')::integer), 0) FROM audit_log
                   WHERE created_at > now() - interval '1 day' AND action = 'admin_codes') > 30 THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'codes_daily_limit');
    END IF;
    v_until := now() + make_interval(days => v_days);
    WITH ins AS (
      INSERT INTO orders (id, user_id, plan_id, amount_cents, currency, channel, status, idempotency_key, expires_at)
      SELECT gen_random_uuid()::text, 'unassigned', p_args->>'plan', 0, 'CNY', 'redeem', 'pending', c, v_until
        FROM jsonb_array_elements_text(p_args->'codes') c
      RETURNING id)
    SELECT jsonb_agg(id) INTO v_ids FROM ins;
    v_detail := jsonb_build_object('plan_id', p_args->>'plan', 'count', v_count, 'expires_at', v_until, 'order_ids', v_ids);

  ELSIF p_op = 'void' THEN
    -- 与 redeem_code 抢同一行锁：已兑换的不会被作废
    v_type := 'order';
    v_uid := p_actor;
    v_object := p_args->>'orderId';
    UPDATE orders SET status = 'failed' WHERE id = v_object AND channel = 'redeem' AND status = 'pending';
    IF NOT FOUND THEN
      RETURN jsonb_build_object('ok', false, 'reason', 'code_not_pending');
    END IF;

  ELSE
    RAISE EXCEPTION 'admin_write_unknown_op';
  END IF;

  PERFORM fn_audit_write('admin_' || p_op, v_uid, v_type, v_object, NULL,
    v_detail || jsonb_build_object('note', v_note, 'op_id', p_op_id, 'via', 'online'));
  RETURN admin_op_result(p_op_id);
END;
$$;

-- ── 3. 兑换码列表：只给后四位，完整的码仅在创建时返回一次 ───────
CREATE OR REPLACE FUNCTION public.admin_codes(p_offset integer DEFAULT 0)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  SELECT coalesce(jsonb_agg(t), '[]'::jsonb) FROM (
    SELECT o.id, right(o.idempotency_key, 4) AS tail, o.plan_id, o.created_at, o.expires_at, o.paid_at, u.email,
           CASE WHEN o.status = 'paid' THEN 'used'
                WHEN EXISTS (SELECT 1 FROM audit_log v WHERE v.action = 'admin_void' AND v.object_id = o.id) THEN 'void'
                WHEN o.status = 'pending' AND (o.expires_at IS NULL OR o.expires_at > now()) THEN 'unused'
                ELSE 'expired' END AS state,
           (SELECT a.detail->>'note' FROM audit_log a
             WHERE a.action = 'admin_codes' AND a.detail->'order_ids' ? o.id LIMIT 1) AS note
      FROM orders o LEFT JOIN auth.users u ON u.sub = o.user_id
     WHERE o.channel = 'redeem'
     ORDER BY o.created_at DESC, o.id LIMIT 51 OFFSET greatest(0, least(coalesce(p_offset, 0), 1000000))) t;
$$;

-- 新函数默认 PUBLIC 可执行，必须同批收回
REVOKE ALL ON FUNCTION public.admin_op_result(text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_write(text, text, text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.admin_codes(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_op_result(text) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_write(text, text, text, jsonb) TO service_role;
GRANT EXECUTE ON FUNCTION public.admin_codes(integer) TO service_role;

COMMIT;
