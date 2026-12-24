-- 转化统计（2026-12-24）：看访客在「来访 → 存书签 → 看到登录提醒 → 打开登录框 → 注册 → 打开购买页 → 付费」哪一步流失。
--
-- 只存「按天 × 事件」的总次数：不存访客标识、账号、IP / UA、网址或来源，无法还原到任何人。
-- 同一台设备每天（存书签为终身）最多计一次，由前端在本机去重。
-- 注册与付费不靠前端上报，直接数 auth.users / orders，刷不了。
-- 表放 private schema，只能经下面两个 service_role 函数读写（report-error 写、admin-console 读）。

BEGIN;

CREATE TABLE IF NOT EXISTS private.funnel_daily (
  day   DATE NOT NULL,
  event TEXT NOT NULL CHECK (event IN ('visit', 'first_save', 'login_prompt', 'auth_open', 'purchase_open')),
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, event)
);
REVOKE ALL ON private.funnel_daily FROM PUBLIC, anon, authenticated;

-- 计数 +1；未知事件或超过全局每分钟上限时静默丢弃，统计永不影响页面
CREATE OR REPLACE FUNCTION public.record_funnel_event(p_event TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = private, public
AS $$
BEGIN
  IF p_event IS NULL OR p_event NOT IN ('visit', 'first_save', 'login_prompt', 'auth_open', 'purchase_open') THEN
    RETURN false;
  END IF;
  IF public.consume_rate_limit('funnel:global', 300, 60) IS NOT TRUE THEN RETURN false; END IF;
  INSERT INTO private.funnel_daily AS f (day, event, count)
  VALUES ((now() AT TIME ZONE 'Asia/Shanghai')::date, p_event, 1)
  ON CONFLICT (day, event) DO UPDATE SET count = f.count + 1;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.record_funnel_event(TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.record_funnel_event(TEXT) TO service_role;

-- 近 7 / 30 天（含今天，北京时间）各步总数。since = 开始统计的日期；窗口不早于它，
-- 否则刚上线时注册数会比来访数多算几天，比例失真。还没有数据时返回 since = null。
CREATE OR REPLACE FUNCTION public.admin_funnel()
RETURNS JSONB
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = private, public
AS $$
  WITH base AS (
    SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date AS today, (SELECT min(day) FROM private.funnel_daily) AS since
  ), win AS (
    SELECT n, greatest(b.today - (n - 1), b.since) AS from_day FROM base b, (VALUES (7), (30)) v(n)
  ), agg AS (
    SELECT w.n, jsonb_build_object(
      'visit', coalesce(sum(f.count) FILTER (WHERE f.event = 'visit'), 0),
      'first_save', coalesce(sum(f.count) FILTER (WHERE f.event = 'first_save'), 0),
      'login_prompt', coalesce(sum(f.count) FILTER (WHERE f.event = 'login_prompt'), 0),
      'auth_open', coalesce(sum(f.count) FILTER (WHERE f.event = 'auth_open'), 0),
      'purchase_open', coalesce(sum(f.count) FILTER (WHERE f.event = 'purchase_open'), 0),
      'registered', (SELECT count(*) FROM auth.users u
        WHERE (u.created_at AT TIME ZONE 'Asia/Shanghai')::date >= w.from_day),
      'paid', (SELECT count(DISTINCT o.user_id) FROM public.orders o
        WHERE o.channel IN ('wechat', 'alipay') AND o.status = 'paid'
          AND (o.paid_at AT TIME ZONE 'Asia/Shanghai')::date >= w.from_day)) AS j
    FROM win w LEFT JOIN private.funnel_daily f ON f.day >= w.from_day
    GROUP BY w.n, w.from_day
  )
  SELECT jsonb_build_object('since', (SELECT since FROM base),
    'd7', (SELECT j FROM agg WHERE n = 7), 'd30', (SELECT j FROM agg WHERE n = 30));
$$;
REVOKE ALL ON FUNCTION public.admin_funnel() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_funnel() TO service_role;

COMMIT;

SELECT pg_notify('pgrst', 'reload schema');
