-- 注销时删除「清除设备」标记（2027-01-02，依赖 20270102000006）
-- purge_user_data 在 20270102000003 版本上只多这一步，其余逐字相同。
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
  v_ban timestamptz;
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_args');
  END IF;

  -- 20261227000010：先登记已注销，其他设备此后不能再写入；旧身份一并登记，用于补删它名下的图片
  PERFORM pg_advisory_xact_lock(hashtextextended('account:' || p_uid, 0));
  INSERT INTO private.closed_accounts (uid_hash)
  SELECT private.uid_hash(p_uid)
  UNION SELECT private.uid_hash(legacy_uuid) FROM public.legacy_identity_map WHERE cb_sub = p_uid
  ON CONFLICT (uid_hash) DO NOTHING;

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
  -- 封禁期未满的只留封禁截止时间，否则注销等于自助解封；其余安全数据与私密空间照删
  SELECT banned_until INTO v_ban FROM public.user_security WHERE user_id = p_uid AND banned_until > now();
  DELETE FROM public.user_security WHERE user_id = p_uid; GET DIAGNOSTICS v_sec = ROW_COUNT;
  IF v_ban IS NOT NULL THEN
    INSERT INTO public.user_security (user_id, banned_until) VALUES (p_uid, v_ban);
  END IF;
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
  DELETE FROM private.ai_turn_charges WHERE uid = p_uid;
  -- 20261230000002：按天记录的来访
  DELETE FROM private.active_days WHERE user_id = p_uid;
  -- 20270102000002：登录时提交的反馈连同截图、回信一起删
  DELETE FROM public.feedback_messages WHERE id IN (SELECT feedback_id FROM private.feedback_threads WHERE user_id = p_uid);
  DELETE FROM private.feedback_images WHERE user_id = p_uid;
  DELETE FROM private.feedback_threads WHERE user_id = p_uid;
  -- 20270102000006：要求其他设备清除本机数据的标记
  DELETE FROM private.device_wipes WHERE user_id = p_uid;
  -- 20261228000001：备份分批清理，见 purge_backup_step
  INSERT INTO private.backup_purge_queue (user_id) VALUES (p_uid)
  ON CONFLICT (user_id) DO UPDATE SET next_id = 0;

  RETURN jsonb_build_object(
    'ok', true,
    'deleted', jsonb_build_object(
      'usage_ledger', v_ledger, 'bookmarks', v_bm,
      'sibling_groups', v_grp, 'categories', v_cat, 'custom_attributes', v_attr,
      'user_security', v_sec, 'error_logs', v_logs, 'link_check_history', v_check,
      'public_category_shares', v_share, 'rate_limit_counters', v_extra,
      'db_backup_rows_purged', false
    ),
    'anonymized', jsonb_build_object('orders', v_orders, 'group_share_keys', v_keys),
    'at', now()
  );
END;
$function$;

REVOKE ALL ON FUNCTION public.purge_user_data(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_user_data(text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
