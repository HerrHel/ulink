-- 注销清理覆盖扩展同意记录：purge_user_data 增加删除 private.ext_consents
--
-- 20261210000001 新增了 private.ext_consents（「保存网站密码」的单独同意 / 撤回记录）。
-- 账号注销后处理活动终止，同意记录属于残留的个人信息，一并删除。
-- cloudbase/tests/lifecycle.test.ts 的残留表快照已覆盖。
--
-- 函数体逐字沿用 20261209000006 的最新定义，只在 api_tokens 之后加一行。

BEGIN;

CREATE OR REPLACE FUNCTION public.purge_user_data(p_uid text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public', 'private'
AS $function$
DECLARE
  v_ledger integer := 0; v_orders integer := 0; v_bm integer := 0;
  v_grp integer := 0; v_cat integer := 0; v_attr integer := 0;
  v_sec integer := 0; v_logs integer := 0; v_check integer := 0;
  v_share integer := 0; v_extra integer := 0; v_keys integer := 0;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_args');
  END IF;

  DELETE FROM public.usage_ledger WHERE user_id = p_uid; GET DIAGNOSTICS v_ledger = ROW_COUNT;
  -- 交易记录法定留存：去标识化而非删除（见 20261124000002 文件头）
  UPDATE public.orders
     SET user_id = 'deleted:' || encode(sha256(convert_to(p_uid, 'UTF8')), 'hex'),
         pay_payload = NULL
   WHERE user_id = p_uid;
  GET DIAGNOSTICS v_orders = ROW_COUNT;
  DELETE FROM public.entitlements WHERE user_id = p_uid;
  DELETE FROM public.link_check_history WHERE user_id = p_uid; GET DIAGNOSTICS v_check = ROW_COUNT;
  DELETE FROM public.error_logs WHERE user_id = p_uid; GET DIAGNOSTICS v_logs = ROW_COUNT;
  DELETE FROM public.public_category_shares WHERE user_id = p_uid; GET DIAGNOSTICS v_share = ROW_COUNT;
  DELETE FROM public.custom_attributes WHERE user_id = p_uid; GET DIAGNOSTICS v_attr = ROW_COUNT;
  DELETE FROM public.user_security WHERE user_id = p_uid; GET DIAGNOSTICS v_sec = ROW_COUNT;
  DELETE FROM public.bookmarks WHERE user_id = p_uid; GET DIAGNOSTICS v_bm = ROW_COUNT;
  DELETE FROM public.sibling_groups WHERE user_id = p_uid; GET DIAGNOSTICS v_grp = ROW_COUNT;
  DELETE FROM public.categories WHERE user_id = p_uid; GET DIAGNOSTICS v_cat = ROW_COUNT;
  -- 20261208000005：分享 key 抹掉归属留作墓碑——删行会释放 key，旧链接可能被别人的同 id 组接管
  UPDATE public.group_share_keys SET user_id = NULL, group_id = NULL WHERE user_id = p_uid;
  GET DIAGNOSTICS v_keys = ROW_COUNT;

  DELETE FROM public.data_history WHERE user_id = p_uid;
  DELETE FROM public.deleted_item_graveyard WHERE user_id = p_uid;
  DELETE FROM public.audit_log WHERE uid = p_uid;
  DELETE FROM public.legacy_identity_map WHERE cb_sub = p_uid OR legacy_uuid = p_uid;
  -- 20261201000007（审计 F-06）：后加的两张用户表
  DELETE FROM public.ai_trial_usage WHERE user_id = p_uid;
  DELETE FROM public.user_quota_tz WHERE user_id = p_uid;
  DELETE FROM private.deep_quota_refunds WHERE uid = p_uid;
  -- 20261209000006：开放 API 令牌——注销后令牌若还在，注销的账号仍能经 kb-api 读数据
  DELETE FROM private.api_tokens WHERE user_id = p_uid;
  -- 20261210000002：扩展「保存网站密码」的同意记录——账号注销后不再保留
  DELETE FROM private.ext_consents WHERE user_id = p_uid;
  -- 限流键形如 feature:<f>:<uid>:<day> / audit:uid:<uid> / share-fork:<uid>：按冒号分段精确匹配，
  -- 不用 LIKE 子串（uid 互为子串会误删他人计数，且 _ / % 是通配符）
  DELETE FROM private.rate_limit_counters
   WHERE position(':' || p_uid || ':' IN ':' || key || ':') > 0;
  GET DIAGNOSTICS v_extra = ROW_COUNT;
  PERFORM private.purge_backup_rows_for_user(p_uid);

  RETURN jsonb_build_object(
    'ok', true,
    'deleted', jsonb_build_object(
      'usage_ledger', v_ledger, 'bookmarks', v_bm,
      'sibling_groups', v_grp, 'categories', v_cat, 'custom_attributes', v_attr,
      'user_security', v_sec, 'error_logs', v_logs, 'link_check_history', v_check,
      'public_category_shares', v_share, 'rate_limit_counters', v_extra,
      'db_backup_rows_purged', true
    ),
    'anonymized', jsonb_build_object('orders', v_orders, 'group_share_keys', v_keys),
    'at', now()
  );
END;
$function$;



SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
