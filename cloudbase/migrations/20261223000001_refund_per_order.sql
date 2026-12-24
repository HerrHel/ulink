-- 退款按单扣减（F-15，2026-12-23 业务决定）
--
-- 旧规则：全额退任一笔订单，整个会员立即终止，没退的订单、兑换码、人工延长一起失效，
-- 与《退款政策》3.2「退还本期费用」、4.2「多个周期按先后顺序累加」不一致。
-- 新规则：全额退款只扣这笔订单的套餐天数；扣完没有剩余才变回免费版。
--   · 只有一笔订单：剩余天数必然不超过套餐天数，结果与旧规则相同（立即终止）。
--   · 部分退款：仍只留痕，不动会员。
--   · 已中断的旧订单：时长早已用完，不从后来重新购买的会员里扣。
--   · 永久会员（人工开通）：不受订单退款影响。
-- 加锁顺序不变（先订单、后权益），与 settle_paid_order / redeem_code 一致。
-- 返回值新增 deducted_days（本次扣减天数）与 expires_at（扣减后的到期时间）。
-- 只替换函数，不改表、不动存量数据；此前已按旧规则终止的会员不会自动恢复。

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
      -- 按付款先后重放该用户的订单（含本单与兑换码），判断本单是否还在当前这段连续会员期内。
      -- 中断过再买的，旧订单早已过期，不能从新订单里扣。
      FOR v_row IN
        SELECT o.id, coalesce(o.paid_at, o.created_at) AS paid_at, p.period_days
          FROM public.orders o JOIN public.plans p ON p.id = o.plan_id
         WHERE o.user_id = v_order.user_id AND (o.status = 'paid' OR o.id = p_order_id)
         ORDER BY 2, o.id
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

COMMENT ON FUNCTION public.mark_order_refunded(text, integer, jsonb) IS
  '登记退款（不发起渠道退款）。累计退满订单金额时扣掉该订单的套餐天数，扣完无剩余则会员终止；部分退款只留痕。';

COMMIT;
