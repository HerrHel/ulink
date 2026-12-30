-- 登录用户按天记录「来过」（2026-12-30）
--
-- 用来回答「注册后有没有再回来」：每个账号每天最多一行，只有账号与日期，
-- 不记具体时间、次数、设备、IP、网址或看了什么。口径写在隐私政策 1.3 / 5.3，改动须同步。
-- 保留 90 天；注销时随 purge_user_data 删除。不进每日备份：备份会让它多留 30 天，丢了也不影响用户。
-- 注销删除见 20261230000003，90 天清理见 20261230000004（单批 SQL 限 10KB，分三份）。
BEGIN;

CREATE TABLE IF NOT EXISTS private.active_days (
  user_id text NOT NULL,
  day     date NOT NULL,
  PRIMARY KEY (user_id, day)
);
CREATE INDEX IF NOT EXISTS idx_active_days_day ON private.active_days (day);
REVOKE ALL ON private.active_days FROM PUBLIC, anon, authenticated;

-- 已注销的账号不再记（其他设备可能还登录着）
DROP TRIGGER IF EXISTS aa_reject_closed_account ON private.active_days;
CREATE TRIGGER aa_reject_closed_account BEFORE INSERT ON private.active_days
  FOR EACH ROW EXECUTE FUNCTION private.reject_closed_account();

-- 只认 auth.uid()，日期由服务器按北京时间取，客户端传不进任何内容
CREATE OR REPLACE FUNCTION public.record_my_active_day()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private AS $$
DECLARE v_uid text := auth.uid();
BEGIN
  IF v_uid IS NULL OR v_uid = '' THEN RETURN false; END IF;
  INSERT INTO private.active_days (user_id, day)
  VALUES (v_uid, (now() AT TIME ZONE 'Asia/Shanghai')::date)
  ON CONFLICT DO NOTHING;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.record_my_active_day() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_my_active_day() TO authenticated;

-- 后台读取。带账号：该用户近 30 天来过几天；不带：全站汇总（不含内部账号）。
-- 回访只算「第 7 天起每一天都有记录可查」的人：注册日 + 7 不早于开始记录那天，且已经过完。
CREATE OR REPLACE FUNCTION public.admin_active(p_uid text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private AS $$
  WITH base AS (
    SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date AS today, (SELECT min(day) FROM private.active_days) AS since
  ), days AS (
    SELECT user_id, day FROM private.active_days
     WHERE CASE WHEN p_uid IS NULL THEN user_id NOT IN (SELECT uid FROM private.internal_accounts) ELSE user_id = p_uid END
  ), reg AS (
    SELECT u.sub, (u.created_at AT TIME ZONE 'Asia/Shanghai')::date + 7 AS from_day FROM auth.users u
     WHERE p_uid IS NULL AND u.sub NOT IN (SELECT uid FROM private.internal_accounts)
       AND private.uid_hash(u.sub) NOT IN (SELECT uid_hash FROM private.closed_accounts)
  ), due AS (
    SELECT r.sub, EXISTS (SELECT 1 FROM days d WHERE d.user_id = r.sub AND d.day >= r.from_day) AS back
      FROM reg r, base b WHERE r.from_day >= b.since AND r.from_day < b.today
  )
  SELECT CASE WHEN p_uid IS NULL THEN jsonb_build_object(
      'since', b.since,
      'd7', (SELECT count(DISTINCT user_id) FROM days WHERE day > b.today - 7),
      'd30', (SELECT count(DISTINCT user_id) FROM days WHERE day > b.today - 30),
      'due', (SELECT count(*) FROM due),
      'back', (SELECT count(*) FROM due WHERE back))
    ELSE jsonb_build_object(
      'since', b.since,
      'd30', (SELECT count(*) FROM days WHERE day > b.today - 30),
      'last', (SELECT max(day) FROM days)) END
    FROM base b
$$;
REVOKE ALL ON FUNCTION public.admin_active(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_active(text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
