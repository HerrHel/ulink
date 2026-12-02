-- 数据库总账审计修复（2026-12-01，docs/DB_AUDIT_20261201.md F-05 / F-06）
--
-- F-05 每日备份清单写于 ai_trial_usage（20261121）与 user_quota_tz（20261127）之前，后来没补：
--      恢复后全员 AI 终身试用计数归零、账号时区与冷却丢失。→ 两表加入 fn_dump_all_tables。
--      （scripts/restore-db-backup.mjs 同步改为：这两表在 2026-12-02 之前的旧备份里允许缺席，
--       恢复时保持现状；之后的备份缺表仍一律拒绝。）
-- F-06 注销清理：
--      - purge_user_data 同样写于两表之前，没删 ai_trial_usage / user_quota_tz；
--      - 限流计数按 `key LIKE '%' || uid || '%'` 子串删除：uid 互为子串时误删他人额度计数，
--        `_` / `%` 还会被当通配符。→ 改为按冒号分段精确匹配。
-- 其余逐字保留原定义（fn_dump_all_tables: 20261103000003；purge_user_data: 20261124000002）。

BEGIN;

CREATE OR REPLACE FUNCTION public.fn_dump_all_tables()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  -- 硬编码表清单（不含 storage/auth 等平台 schema），用 %I 格式化防注入
  v_tables text[] := ARRAY[
    'plans', 'bookmarks', 'categories', 'sibling_groups', 'custom_attributes',
    'data_history', 'deleted_item_graveyard', 'entitlements', 'usage_ledger',
    'orders', 'error_logs', 'link_check_history', 'feedback_messages',
    'public_category_shares', 'user_security', 'legacy_identity_map', 'audit_log',
    -- 20261201000007（审计 F-05）：后加的两张用户表
    'ai_trial_usage', 'user_quota_tz'
  ];
  v_table   text;
  v_rows    jsonb;
  v_tables_json jsonb := '{}'::jsonb;
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    EXECUTE format('SELECT coalesce(jsonb_agg(x), ''[]''::jsonb) FROM public.%I x', v_table)
      INTO v_rows;
    v_tables_json := v_tables_json || jsonb_build_object(v_table, v_rows);
  END LOOP;

  RETURN jsonb_build_object(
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
  v_share integer := 0; v_extra integer := 0;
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

  DELETE FROM public.data_history WHERE user_id = p_uid;
  DELETE FROM public.deleted_item_graveyard WHERE user_id = p_uid;
  DELETE FROM public.audit_log WHERE uid = p_uid;
  DELETE FROM public.legacy_identity_map WHERE cb_sub = p_uid OR legacy_uuid = p_uid;
  -- 20261201000007（审计 F-06）：后加的两张用户表
  DELETE FROM public.ai_trial_usage WHERE user_id = p_uid;
  DELETE FROM public.user_quota_tz WHERE user_id = p_uid;
  DELETE FROM private.deep_quota_refunds WHERE uid = p_uid;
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
    'anonymized', jsonb_build_object('orders', v_orders),
    'at', now()
  );
END;
$function$;

COMMIT;
