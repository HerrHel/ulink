-- 退出其他设备时，要求那台设备同时清除本机书签（2027-01-02）
--
-- 平台的「踢设备」接口带不了附加信息，所以另存一条标记：账号 + 设备编号 + 时间，不含设备名、IP 或内容。
-- 被退出的设备令牌可能早已过期，读标记时无法证明身份，因此允许匿名按「账号 + 设备编号」查询：
-- 设备编号是随机 UUID，只有那台设备和账号本人知道，且只返回标记存在多久。
-- 标记留 1 年（设备可能很久才再打开）；账号在那台设备重新登录后由前端取消。
-- 不进每日备份：恢复旧标记会让已重新登录的设备再被清一次。
-- 注销删除见 20270102000003，到期清理见 20270102000004（单批 SQL 限 10KB）。
BEGIN;

CREATE TABLE IF NOT EXISTS private.device_wipes (
  user_id    text NOT NULL,
  device_id  text NOT NULL CHECK (device_id ~ '^[A-Za-z0-9_-]{16,64}$'),
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_device_wipes_created ON private.device_wipes (created_at);
REVOKE ALL ON private.device_wipes FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS aa_reject_closed_account ON private.device_wipes;
CREATE TRIGGER aa_reject_closed_account BEFORE INSERT ON private.device_wipes
  FOR EACH ROW EXECUTE FUNCTION private.reject_closed_account();

-- 只能标记自己账号下的设备；每个账号最多留 200 条，超出的从最早的删起
CREATE OR REPLACE FUNCTION public.request_my_device_wipe(p_device_ids text[])
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private AS $$
DECLARE v_uid text := auth.uid();
BEGIN
  IF v_uid IS NULL OR v_uid = '' OR coalesce(cardinality(p_device_ids), 0) NOT BETWEEN 1 AND 100 THEN
    RETURN false;
  END IF;
  INSERT INTO private.device_wipes (user_id, device_id)
  SELECT DISTINCT v_uid, d FROM unnest(p_device_ids) AS d
  ON CONFLICT (user_id, device_id) DO UPDATE SET created_at = now();
  DELETE FROM private.device_wipes w
   WHERE w.user_id = v_uid AND w.device_id IN (
     SELECT device_id FROM private.device_wipes WHERE user_id = v_uid
      ORDER BY created_at DESC, device_id OFFSET 200);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.request_my_device_wipe(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.request_my_device_wipe(text[]) TO authenticated;

CREATE OR REPLACE FUNCTION public.cancel_my_device_wipe(p_device_ids text[])
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private AS $$
DECLARE v_uid text := auth.uid();
BEGIN
  IF v_uid IS NULL OR v_uid = '' THEN RETURN false; END IF;
  DELETE FROM private.device_wipes WHERE user_id = v_uid AND device_id = ANY (p_device_ids);
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.cancel_my_device_wipe(text[]) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.cancel_my_device_wipe(text[]) TO authenticated;

-- 标记已存在多少秒，最小为 1：返回 0 会被前端 SDK 当成空值，等于「没有标记」；没有标记返回 NULL
CREATE OR REPLACE FUNCTION public.device_wipe_age(p_uid text, p_device_id text)
RETURNS integer LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private AS $$
  SELECT greatest(1, extract(epoch FROM now() - created_at))::integer
    FROM private.device_wipes WHERE user_id = p_uid AND device_id = p_device_id
$$;
REVOKE ALL ON FUNCTION public.device_wipe_age(text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.device_wipe_age(text, text) TO anon, authenticated;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
