-- 注销时由 account 当场删掉登录记录；没删成的发邮件提醒管理员（2026-12-29，依赖 20261226000016、20261227000010）
--
-- 隐私政策承诺 3 个工作日内移除账号记录，漏删的只能人工补，不提醒就会忘。
-- 沿用异常收款提醒的通道：maintenance 每 10 分钟问 billing_job，有要提醒的才唤起 admin-console 发信。
-- 刚注销 5 分钟内可能正在删，先不提醒；之后马上提醒一次，再往后每 24 小时一次，删完即停。不返回邮箱与账号标识，只有哈希。

BEGIN;

CREATE OR REPLACE FUNCTION public.list_closed_alerts()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  WITH pending AS (
    SELECT 'closed:' || c.uid_hash AS key, c.closed_at AS at
      FROM auth.users u JOIN private.closed_accounts c ON c.uid_hash = private.uid_hash(u.sub)
     WHERE c.closed_at < now() - interval '5 minutes')
  SELECT coalesce(jsonb_agg(p ORDER BY p.at), '[]'::jsonb) FROM pending p
   WHERE EXISTS (SELECT 1 FROM pending x WHERE NOT EXISTS (
     SELECT 1 FROM private.billing_alerts_sent s WHERE s.key = x.key AND s.sent_at > now() - interval '1 day'));
$$;

-- 重复登记时刷新时间：注销提醒要按最近一次发信算间隔；异常收款仍只提醒一次
CREATE OR REPLACE FUNCTION public.mark_billing_alerts(p_keys jsonb)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  INSERT INTO private.billing_alerts_sent (key) SELECT DISTINCT jsonb_array_elements_text(p_keys)
  ON CONFLICT (key) DO UPDATE SET sent_at = now();
$$;

CREATE OR REPLACE FUNCTION public.billing_job(p_finished boolean DEFAULT false)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
BEGIN
  IF p_finished THEN
    INSERT INTO private.billing_job (ran_at) VALUES (now()) ON CONFLICT (id) DO UPDATE SET ran_at = now();
    DELETE FROM private.order_checks WHERE checked_at < now() - interval '60 days';
    -- 登录记录删掉后提醒登记就没用了，不留账号哈希
    DELETE FROM private.billing_alerts_sent WHERE key LIKE 'closed:%' AND sent_at < now() - interval '7 days';
  END IF;
  RETURN jsonb_build_object('orders', jsonb_array_length(list_reconcile_orders(100)),
                            'alerts', jsonb_array_length(list_billing_alerts()) + jsonb_array_length(list_closed_alerts()));
END;
$$;

-- 能否由系统删掉登录记录：必须已登记注销；封禁中的不行，否则用同一邮箱重新注册就等于自助解封
CREATE OR REPLACE FUNCTION public.closed_account_deletable(p_uid text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (SELECT 1 FROM private.closed_accounts WHERE uid_hash = private.uid_hash(p_uid))
     AND NOT EXISTS (SELECT 1 FROM user_security WHERE user_id = p_uid AND banned_until > now());
$$;

REVOKE ALL ON FUNCTION public.closed_account_deletable(text), public.list_closed_alerts(), public.mark_billing_alerts(jsonb), public.billing_job(boolean)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.closed_account_deletable(text), public.list_closed_alerts(), public.mark_billing_alerts(jsonb), public.billing_job(boolean) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
