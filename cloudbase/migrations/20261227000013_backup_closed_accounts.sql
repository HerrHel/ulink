-- 每日备份带上注销登记（2026-12-27，依赖 20261227000010）
-- fn_dump_all_tables 在 20261226000041 版本上只多一张表。
BEGIN;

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
  v_private text[] := ARRAY['api_tokens', 'ext_consents', 'admin_passkeys', 'share_stats_daily', 'funnel_daily', 'group_image_queue', 'ai_trial_kept', 'closed_accounts'];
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
