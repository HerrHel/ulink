-- 已注销账号不能再下单、兑换、用 AI、改分享（2026-12-27，依赖 20261227000010）
-- 这些入口由云函数以服务端身份写入，没有 auth.uid()，触发器拦不到：别的设备页面还开着时，
-- 用户能付款买到一个无法同步的会员，已清空的用量记录也会重新长出来。
-- 各入口都先过封禁检查，把「已注销」并进去即可，对用户显示为「账号已被限制」。
BEGIN;

CREATE OR REPLACE FUNCTION private.is_banned(p_uid text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private
AS $$
  SELECT EXISTS (SELECT 1 FROM public.user_security WHERE user_id = p_uid AND banned_until > now())
      OR EXISTS (SELECT 1 FROM private.closed_accounts WHERE uid_hash = private.uid_hash(p_uid))
$$;
REVOKE ALL ON FUNCTION private.is_banned(text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.fn_assert_not_banned(p_uid text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private AS $$
DECLARE v_until timestamptz;
BEGIN
  IF p_uid IS NULL OR length(btrim(p_uid)) = 0 THEN RETURN; END IF;
  SELECT max(banned_until) INTO v_until FROM public.user_security WHERE user_id = p_uid;
  IF v_until IS NOT NULL AND v_until > now() THEN
    RAISE EXCEPTION 'account_banned_until_%', to_char(v_until, 'YYYY-MM-DD HH24:MI');
  END IF;
  -- 与 purge_user_data 的独占锁配对：注销与下单同时发生时，订单不会落在已注销的账号名下
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('account:' || p_uid, 0));
  IF EXISTS (SELECT 1 FROM private.closed_accounts WHERE uid_hash = private.uid_hash(p_uid)) THEN
    RAISE EXCEPTION 'account_banned_closed';
  END IF;
END $$;
REVOKE ALL ON FUNCTION public.fn_assert_not_banned(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.fn_assert_not_banned(text) TO service_role;

-- 封禁期内注销会留下一行只含封禁截止时间的安全记录：本人也不能再往里写校验值
DROP TRIGGER IF EXISTS aa_reject_closed_account ON public.user_security;
CREATE TRIGGER aa_reject_closed_account BEFORE INSERT OR UPDATE ON public.user_security
  FOR EACH ROW EXECUTE FUNCTION private.reject_closed_account();

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
