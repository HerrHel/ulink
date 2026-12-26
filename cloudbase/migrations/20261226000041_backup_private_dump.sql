-- 注销清掉图片登记；每日备份带上 private 表（依赖 20261226000040；单批 10KB 上限故拆两份）
-- purge_user_data 在 20261226000014 版本上只加一行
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
  -- 20261226000013：试用已用次数只留账号标识的哈希，防止注销后重新登录又得到一轮试用
  INSERT INTO private.ai_trial_kept AS k (uid_hash, used, limit_floor)
  SELECT private.uid_hash(p_uid), used, limit_floor FROM public.ai_trial_usage WHERE user_id = p_uid AND used > 0
  ON CONFLICT (uid_hash) DO UPDATE
     SET used = greatest(k.used, EXCLUDED.used), limit_floor = EXCLUDED.limit_floor, kept_at = now();
  DELETE FROM public.ai_trial_usage WHERE user_id = p_uid;
  DELETE FROM public.user_quota_tz WHERE user_id = p_uid;
  DELETE FROM private.deep_quota_refunds WHERE uid = p_uid;
  -- 20261209000006：开放 API 令牌——注销后令牌若还在，注销的账号仍能经 kb-api 读数据
  DELETE FROM private.api_tokens WHERE user_id = p_uid;
  -- 20261210000002：扩展「保存网站密码」的同意记录——账号注销后不再保留
  DELETE FROM private.ext_consents WHERE user_id = p_uid;
  -- 20261215000002：AI 对话与个人记忆云同步数据
  DELETE FROM public.ai_chat_sessions WHERE user_id = p_uid;
  DELETE FROM public.ai_user_profiles WHERE user_id = p_uid;
  -- 限流键形如 feature:<f>:<uid>:<day> / audit:uid:<uid> / share-fork:<uid>：按冒号分段精确匹配
  DELETE FROM private.rate_limit_counters
   WHERE position(':' || p_uid || ':' IN ':' || key || ':') > 0;
  GET DIAGNOSTICS v_extra = ROW_COUNT;
  DELETE FROM private.group_image_queue WHERE user_id = p_uid;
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

CREATE OR REPLACE FUNCTION public.fn_dump_all_tables()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_tables text[] := ARRAY[
    'plans', 'bookmarks', 'categories', 'sibling_groups', 'custom_attributes',
    'data_history', 'deleted_item_graveyard', 'entitlements', 'usage_ledger',
    'orders', 'error_logs', 'link_check_history', 'feedback_messages',
    'public_category_shares', 'user_security', 'legacy_identity_map', 'audit_log',
    'ai_trial_usage', 'user_quota_tz',
    'group_share_keys', 'vault_sync', 'vault_items',
    'ai_chat_sessions', 'ai_user_profiles'
  ];
  v_table   text;
  v_rows    jsonb;
  v_tables_json jsonb := '{}'::jsonb;
  -- private 下需要长期保留的表，单独放 private_tables：整库恢复脚本不动它们（docs/BACKUP.md）
  v_private text[] := ARRAY['api_tokens', 'ext_consents', 'admin_passkeys', 'share_stats_daily', 'funnel_daily', 'group_image_queue', 'ai_trial_kept'];
  v_private_json jsonb := '{}'::jsonb;
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    -- 保留 vault_sync 迁移的旧环境兼容性（缺少独立分享表时跳过）
    IF v_table='group_share_keys' AND to_regclass('public.group_share_keys') IS NULL THEN CONTINUE; END IF;
    EXECUTE format('SELECT coalesce(jsonb_agg(x), ''[]''::jsonb) FROM public.%I x', v_table)
      INTO v_rows;
    v_tables_json := v_tables_json || jsonb_build_object(v_table, v_rows);
  END LOOP;

  FOREACH v_table IN ARRAY v_private LOOP
    EXECUTE format('SELECT coalesce(jsonb_agg(x), ''[]''::jsonb) FROM private.%I x', v_table)
      INTO v_rows;
    v_private_json := v_private_json || jsonb_build_object(v_table, v_rows);
  END LOOP;

  RETURN jsonb_build_object(
    'private_tables', v_private_json,
    'version', 1,
    'exported_at', now(),
    'row_counts', (
      SELECT jsonb_object_agg(key, jsonb_array_length(value))
      FROM jsonb_each(v_tables_json)
    ),
    'tables', v_tables_json
  );
END;
$function$;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
