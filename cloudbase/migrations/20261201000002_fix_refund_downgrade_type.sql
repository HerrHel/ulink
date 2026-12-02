-- 数据库总账审计修复 1/3（2026-12-01，docs/DB_AUDIT_20261201.md F-01）：退款 RPC 必然崩溃
--
-- 20261031000003 把 v_downgraded 声明成 boolean，却 GET DIAGNOSTICS 写入 ROW_COUNT，RETURN 里再算
-- `v_full AND v_downgraded > 0`。PG 没有 boolean > integer 运算符：只要请求通过校验走到 RETURN
-- （含部分退款）就 42883 回滚，退款留痕与全额退款自动降级从未生效。
-- 修复：v_downgraded 改 integer，其余逐字保留 20261031000003 的定义。CREATE OR REPLACE 保留原授权。
-- （tcb db execute 单批 ≤10KB，故审计修复拆成 3 个文件。）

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
  v_downgraded integer := 0;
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
    -- 退款即终止当前付费权益（free 档无 entitlements 行，无需处理）
    UPDATE public.entitlements
       SET status     = 'refunded',
           expires_at = least(coalesce(expires_at, now()), now()),
           updated_at = now()
     WHERE user_id = v_order.user_id
       AND plan_id <> 'free'
       AND status IN ('active', 'grace');
    GET DIAGNOSTICS v_downgraded = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object(
    'ok', v_updated > 0,
    'full_refund', v_full,
    'refunded_cents', v_new_total,
    'downgraded', v_full AND v_downgraded > 0
  );
END;
$function$;

COMMIT;
