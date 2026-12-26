-- 用户诊断的「登录过的设备」：读平台登录会话（auth.token）里自带的浏览器信息，不新增任何收集。
--
-- 只返回 User-Agent 与最近登录时间，不返回 IP、设备标识、令牌；admin-console 再把 User-Agent 归成
-- 「Windows 电脑 · Edge」这样的大致名称，原文不出云函数。只在单个用户的诊断里用于排查故障，
-- 不做统计、筛选或用户画像（隐私政策对网络日志的用途限定）。
-- 会话表由平台维护，动态执行：表或列变了只影响这一块，查不到就返回空数组。

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_devices(p_uid text)
RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE v jsonb;
BEGIN
  IF p_uid IS NULL OR p_uid = '' OR to_regclass('auth.token') IS NULL THEN RETURN '[]'::jsonb; END IF;
  -- 非浏览器的会话（服务端代登录等，UA 为 node）不算设备
  EXECUTE $q$
    SELECT coalesce(jsonb_agg(jsonb_build_object('ua', ua, 'at', at) ORDER BY at DESC), '[]'::jsonb)
      FROM (SELECT left(user_agent, 400) AS ua, max(created_at) AS at FROM auth.token
             WHERE user_id = $1 AND user_agent LIKE 'Mozilla/%' GROUP BY 1 ORDER BY 2 DESC LIMIT 20) t
  $q$ INTO v USING p_uid;
  RETURN v;
END;
$$;

REVOKE ALL ON FUNCTION public.admin_devices(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_devices(text) TO service_role;

COMMENT ON FUNCTION public.admin_devices(text) IS '仅 service_role：用户诊断的登录设备。STABLE，不可写，不含 IP。';

COMMIT;

SELECT pg_notify('pgrst', 'reload schema');
