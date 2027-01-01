-- 登录用户最后一次来的时间（2027-01-02）
--
-- 在来访日期上加一列：只有最近那天带时间，每次覆盖，来了新的一天就抹掉旧的，
-- 所以库里每个账号最多一个时刻，不形成作息记录。口径写在隐私政策 1.3 / 5.3，改动须同步。
-- 注销删除、90 天清理、不进备份、已注销账号不再记，都沿用 active_days 原有的那套。
-- ⚠️ 先发布带新版隐私政策的站点，再执行本迁移。
BEGIN;

ALTER TABLE private.active_days ADD COLUMN IF NOT EXISTS seen_at timestamptz;

-- 只认 auth.uid()，日期与时间都由服务器取，客户端传不进任何内容
CREATE OR REPLACE FUNCTION public.record_my_active_day()
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private AS $$
DECLARE
  v_uid text := auth.uid();
  v_day date := (now() AT TIME ZONE 'Asia/Shanghai')::date;
BEGIN
  IF v_uid IS NULL OR v_uid = '' THEN RETURN false; END IF;
  INSERT INTO private.active_days AS d (user_id, day, seen_at) VALUES (v_uid, v_day, now())
  ON CONFLICT (user_id, day) DO UPDATE SET seen_at = greatest(d.seen_at, EXCLUDED.seen_at);
  UPDATE private.active_days SET seen_at = NULL WHERE user_id = v_uid AND day < v_day AND seen_at IS NOT NULL;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.record_my_active_day() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_my_active_day() TO authenticated;

-- 与 20261230000002 相同，只在单个用户的结果里多一个 at（最后一次来的时间；加这列之前的为空）
CREATE OR REPLACE FUNCTION public.admin_active(p_uid text DEFAULT NULL)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private AS $$
  WITH base AS (
    SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date AS today, (SELECT min(day) FROM private.active_days) AS since
  ), days AS (
    SELECT user_id, day, seen_at FROM private.active_days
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
      'last', (SELECT max(day) FROM days),
      'at', (SELECT max(seen_at) FROM days)) END
    FROM base b
$$;
REVOKE ALL ON FUNCTION public.admin_active(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_active(text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
