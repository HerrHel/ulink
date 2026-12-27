-- 注销只删本人目录下的图片；没删完的由每日任务补删（2026-12-27，依赖 20261227000010）
-- cleanup_expired_data 除新增第 ⑦ 步外与 20261226000015 逐字相同。
BEGIN;

-- 旧版从笔记里提取图片地址：转存他人分享的笔记时图片仍指向原作者的文件，注销会误删原作者的图。
-- 改为只认本人（含旧身份）目录。
CREATE OR REPLACE FUNCTION public.list_user_image_paths(p_uid text)
RETURNS text[] LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_paths text[];
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN RETURN ARRAY[]::text[]; END IF;
  SELECT coalesce(array_agg(o.name ORDER BY o.name), ARRAY[]::text[]) INTO v_paths
    FROM storage.objects o
   WHERE o.bucket_id = 'group-images'
     AND split_part(o.name, '/', 1) IN (
       SELECT p_uid UNION SELECT legacy_uuid FROM public.legacy_identity_map WHERE cb_sub = p_uid);
  RETURN v_paths;
END $$;
REVOKE ALL ON FUNCTION public.list_user_image_paths(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_user_image_paths(text) TO service_role;

-- 注销时没删掉的图片（超时、网络失败、数量太多），每次最多 200 个
CREATE OR REPLACE FUNCTION public.list_closed_account_images()
RETURNS text[] LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private AS $$
  SELECT coalesce(array_agg(name), ARRAY[]::text[]) FROM (
    SELECT o.name FROM storage.objects o
     WHERE o.bucket_id = 'group-images'
       AND private.uid_hash(split_part(o.name, '/', 1)) IN (SELECT uid_hash FROM private.closed_accounts)
     ORDER BY o.name LIMIT 200) t
$$;
REVOKE ALL ON FUNCTION public.list_closed_account_images() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_closed_account_images() TO service_role;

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
