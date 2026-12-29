-- 有原路退款还没确认结果时，不许登记另一个金额的退款（2026-12-29，其余与 20261229000026 逐字相同，依赖 20261229000030）
BEGIN;

CREATE OR REPLACE FUNCTION public.mark_order_refunded(p_order_id text, p_cents integer, p_raw jsonb DEFAULT '{}'::jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_order      public.orders%ROWTYPE;
  v_updated    integer;
  v_new_total  integer;
  v_full       boolean;
  v_downgraded boolean := false;
  v_ent        public.entitlements%ROWTYPE;
  v_row        record;
  v_chain_end  timestamptz;
  v_mine       boolean := false;
  v_days       integer := 0;
  v_order_days integer;
  v_left_plan  text;
  v_expires    timestamptz;
BEGIN
  SELECT * INTO v_order FROM public.orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'order_not_found');
  END IF;
  IF v_order.status <> 'paid' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_paid', 'status', v_order.status);
  END IF;
  IF p_cents IS NULL OR p_cents <= 0 OR p_cents > v_order.amount_cents THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_refund_amount');
  END IF;

  -- 渠道那边可能已经全退：这时登记另一个金额，退成后就登记不上，再发起还会换新单号。
  -- 只拦 24 小时，被渠道明确拒绝的也不会一直卡住
  IF EXISTS (SELECT 1 FROM private.channel_refunds r
              WHERE r.order_id = p_order_id AND r.state = 'pending' AND r.requested_at > now() - interval '1 day'
                AND r.refunded_before = coalesce(v_order.refunded_cents, 0) AND r.cents <> p_cents) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'refund_pending');
  END IF;

  v_new_total := coalesce(v_order.refunded_cents, 0) + p_cents;
  IF v_new_total > v_order.amount_cents THEN
    -- 累计退款不能超过订单金额
    RETURN jsonb_build_object(
      'ok', false,
      'reason', 'refund_exceeds_order',
      'amount_cents', v_order.amount_cents,
      'refunded_cents', coalesce(v_order.refunded_cents, 0)
    );
  END IF;
  v_full := v_new_total >= v_order.amount_cents;

  UPDATE public.orders
     SET status          = CASE WHEN v_full THEN 'refunded' ELSE status END,
         refunded_cents  = v_new_total,
         refunded_at     = now(),
         raw_callback    = coalesce(raw_callback, '{}'::jsonb)
                             || jsonb_build_object('refund', p_raw)
   WHERE id = p_order_id;
  GET DIAGNOSTICS v_updated = ROW_COUNT;

  IF v_full AND v_updated > 0 THEN
    SELECT * INTO v_ent FROM public.entitlements WHERE user_id = v_order.user_id FOR UPDATE;
    v_expires := v_ent.expires_at;
    -- 永久会员（expires_at 为空）只能由人工开通，与任何订单无关，保留
    IF FOUND AND v_ent.plan_id <> 'free' AND v_ent.status IN ('active', 'grace')
       AND v_ent.expires_at IS NOT NULL THEN
      -- 按先后重放该用户的订单（含本单与兑换码）和后台延长（取自操作记录），判断本单是否还在当前这段连续会员期内。
      -- 中断过再买的，旧订单早已过期，不能从新订单里扣。
      FOR v_row IN
        SELECT o.id, coalesce(o.paid_at, o.created_at) AS paid_at, p.period_days
          FROM public.orders o JOIN public.plans p ON p.id = o.plan_id
         WHERE o.user_id = v_order.user_id AND (o.status = 'paid' OR o.id = p_order_id)
        UNION ALL
        SELECT NULL, a.created_at, (a.detail->>'days')::integer
          FROM public.audit_log a
         WHERE a.uid = v_order.user_id AND a.action = 'admin_grant' AND a.detail->>'days' ~ '^[0-9]{1,4}$'
         ORDER BY 2, 1
      LOOP
        IF v_chain_end IS NULL OR v_row.paid_at > v_chain_end THEN
          v_mine := false;
          v_chain_end := v_row.paid_at;
        END IF;
        v_chain_end := v_chain_end + make_interval(days => v_row.period_days);
        IF v_row.id = p_order_id THEN
          v_mine := true;
          v_order_days := v_row.period_days;
        END IF;
      END LOOP;

      IF v_mine THEN
        v_days := v_order_days;
        v_expires := v_ent.expires_at - make_interval(days => v_days);
        v_downgraded := v_expires <= now();
        -- 剩余时长归最近一笔未退的订单；只剩人工延长时沿用原套餐
        SELECT o.plan_id INTO v_left_plan
          FROM public.orders o
         WHERE o.user_id = v_order.user_id AND o.status = 'paid'
         ORDER BY coalesce(o.paid_at, o.created_at) DESC, o.id DESC
         LIMIT 1;
        v_expires := CASE WHEN v_downgraded THEN least(v_ent.expires_at, now()) ELSE v_expires END;
        UPDATE public.entitlements
           SET status     = CASE WHEN v_downgraded THEN 'refunded' ELSE status END,
               plan_id    = CASE WHEN v_downgraded THEN plan_id ELSE coalesce(v_left_plan, plan_id) END,
               expires_at = v_expires,
               updated_at = now()
         WHERE user_id = v_order.user_id;
      END IF;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', v_updated > 0,
    'full_refund', v_full,
    'refunded_cents', v_new_total,
    'downgraded', v_downgraded,
    'deducted_days', v_days,
    'expires_at', v_expires
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.mark_order_refunded(text, integer, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.mark_order_refunded(text, integer, jsonb) TO service_role;

COMMIT;
