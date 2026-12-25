-- 后台转化统计加「注册后存下自己的书签」：按注册周（周一起，北京时间）看最近 6 周。
--
-- 全部由现有数据推算，不新增任何上报，因此也能看到开始统计之前注册的人（不受 since 限制）。
-- 「自己的书签」= 不是初始示例（id 规则与 src/lib/retentionPrompts.ts 的 SEED_BOOKMARK_IDS 对应，由契约测试钉住）。
-- 只返回人数，不含账号与书签内容。
-- 其余字段与 20261224000001 相同。

BEGIN;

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
  ), own AS (
    -- 每人最早一次存下自己书签的时间；已彻底删除的只剩删除时间，用它兜底（只会偏晚，不会多算）
    SELECT user_id, min(at) AS at FROM (
      SELECT user_id, id, created_at AS at FROM public.bookmarks
      UNION ALL
      SELECT user_id, item_id, deleted_at FROM public.deleted_item_graveyard WHERE table_name = 'bookmarks'
    ) x WHERE id !~ '^(s?b[0-9]{1,2}|bm_ulink_[a-z_]+)$' GROUP BY user_id
  ), cohort AS (
    SELECT date_trunc('week', u.created_at AT TIME ZONE 'Asia/Shanghai')::date AS week, count(*) AS registered,
      count(*) FILTER (WHERE o.at <= u.created_at + interval '24 hours') AS own_day1,
      count(o.at) AS own_ever
    FROM auth.users u LEFT JOIN own o ON o.user_id = u.sub
    WHERE (u.created_at AT TIME ZONE 'Asia/Shanghai')::date >= date_trunc('week', (SELECT today FROM base))::date - 35
    GROUP BY 1
  )
  SELECT jsonb_build_object('since', (SELECT since FROM base),
    'cohorts', (SELECT coalesce(jsonb_agg(to_jsonb(c) ORDER BY c.week DESC), '[]'::jsonb) FROM cohort c),
    'd7', (SELECT j FROM agg WHERE n = 7), 'd30', (SELECT j FROM agg WHERE n = 30));
$$;
REVOKE ALL ON FUNCTION public.admin_funnel() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_funnel() TO service_role;

COMMIT;

SELECT pg_notify('pgrst', 'reload schema');
