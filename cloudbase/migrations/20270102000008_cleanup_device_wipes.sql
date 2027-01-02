-- 「清除设备」标记只留 1 年（2027-01-02，依赖 20270102000006）
-- cleanup_expired_data 在 20270102000004 版本上只多第 ⑩ 步，其余逐字相同。
BEGIN;

CREATE OR REPLACE FUNCTION public.cleanup_expired_data(
  p_error_log_days integer DEFAULT 365,
  p_trash_days     integer DEFAULT 0
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_logs    integer := 0;
  v_trash   integer := 0;
  v_bm      integer := 0;
  v_grp     integer := 0;
  v_hist    integer := 0;
  v_expired integer := 0;
  v_anon    integer := 0;
BEGIN
  IF p_error_log_days IS NULL OR p_error_log_days < 1 THEN
    p_error_log_days := 365;
  END IF;

  -- ① 错误日志：超过保留期即删除
  DELETE FROM public.error_logs
   WHERE created_at < now() - make_interval(days => p_error_log_days);
  GET DIAGNOSTICS v_logs = ROW_COUNT;

  -- ② 回收站软删除数据：默认不清理（p_trash_days=0 表示关闭）
  IF p_trash_days > 0 THEN
    DELETE FROM public.bookmarks
     WHERE deleted_at IS NOT NULL
       AND deleted_at < now() - make_interval(days => p_trash_days);
    GET DIAGNOSTICS v_bm = ROW_COUNT;

    DELETE FROM public.sibling_groups
     WHERE deleted_at IS NOT NULL
       AND deleted_at < now() - make_interval(days => p_trash_days);
    GET DIAGNOSTICS v_grp = ROW_COUNT;

    v_trash := v_bm + v_grp;
  END IF;

  -- ③ 历史版本：按用户 plan 的 history.days 保留（无权益/未配置按 90 天）
  DELETE FROM public.data_history dh
   USING (
     SELECT DISTINCT h.user_id,
            coalesce(
              (public.resolve_entitlement(h.user_id) -> 'features' ->> 'history.days')::int,
              90
            ) AS keep_days
       FROM public.data_history h
   ) u
   WHERE dh.user_id = u.user_id
     AND dh.created_at < now() - make_interval(days => GREATEST(u.keep_days, 1));
  GET DIAGNOSTICS v_hist = ROW_COUNT;

  -- ④ 自动将超过 expires_at 的待支付订单标记为 failed（超期未付款）
  UPDATE public.orders
     SET status = 'failed'
   WHERE status = 'pending'
     AND expires_at IS NOT NULL
     AND expires_at < now();
  GET DIAGNOSTICS v_expired = ROW_COUNT;

  -- ⑤ 已注销用户的去标识化订单：交易完成（有退款按退款时间）满 3 年后删除
  DELETE FROM public.orders
   WHERE user_id LIKE 'deleted:%'
     AND GREATEST(created_at, coalesce(paid_at, created_at), coalesce(refunded_at, created_at))
         < now() - interval '3 years';
  GET DIAGNOSTICS v_anon = ROW_COUNT;

  -- ⑥ 已注销账号的试用次数哈希记录：满 1 年删除（20261226000013）
  DELETE FROM private.ai_trial_kept WHERE kept_at < now() - interval '1 year';

  -- ⑦ 已注销账号：封禁到期即删残留的封禁记录；登记满 1 年连同封禁记录一起删（20261227000010）
  DELETE FROM public.user_security s USING private.closed_accounts c
   WHERE c.uid_hash = private.uid_hash(s.user_id)
     AND (s.banned_until IS NULL OR s.banned_until <= now() OR c.closed_at < now() - interval '1 year');
  DELETE FROM private.closed_accounts WHERE closed_at < now() - interval '1 year';

  -- ⑧ 按天记录的来访：只留 90 天（20261230000002，与隐私政策 5.3 一致）
  DELETE FROM private.active_days WHERE day <= (now() AT TIME ZONE 'Asia/Shanghai')::date - 90;

  -- ⑨ 反馈截图：只留 90 天（20270102000002，与隐私政策 5.3 一致）
  DELETE FROM private.feedback_images WHERE created_at < now() - interval '90 days';

  -- ⑩ 要求其他设备清除本机数据的标记：只留 1 年（20270102000006，与隐私政策 5.3 一致）
  DELETE FROM private.device_wipes WHERE created_at < now() - interval '1 year';

  RETURN jsonb_build_object(
    'ok', true,
    'error_logs_deleted', v_logs,
    'trash_deleted', v_trash,
    'trash_enabled', (p_trash_days > 0),
    'history_deleted', v_hist,
    'expired_orders_failed', v_expired,
    'anonymized_orders_deleted', v_anon,
    'at', now()
  );
END;
$$;

REVOKE ALL ON FUNCTION public.cleanup_expired_data(integer, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_data(integer, integer) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
