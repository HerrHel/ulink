-- 转化统计加「导入书签文件」：导入了、其中带子文件夹的、子文件夹转成了标签的各多少次，用来判断要不要做子分类。
--
-- 与其他动作同一张表、同一口径：只有按天 × 事件的总次数，不含文件夹名、账号、设备标识或书签内容；
-- 同一台设备每个动作每天最多计一次。admin_funnel 其余字段与 20261225000005 相同。

BEGIN;

ALTER TABLE private.funnel_daily DROP CONSTRAINT IF EXISTS funnel_daily_event_check;
ALTER TABLE private.funnel_daily ADD CONSTRAINT funnel_daily_event_check CHECK (event IN ('visit', 'first_save', 'login_prompt', 'auth_open', 'purchase_open',
      'organize_plan', 'organize_apply', 'organize_undo', 'enrich_plan', 'enrich_apply', 'enrich_undo',
      'import_file', 'import_nested', 'import_nested_tags'));

CREATE OR REPLACE FUNCTION public.record_funnel_event(p_event TEXT)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = private, public
AS $$
BEGIN
  IF p_event IS NULL OR p_event NOT IN ('visit', 'first_save', 'login_prompt', 'auth_open', 'purchase_open',
      'organize_plan', 'organize_apply', 'organize_undo', 'enrich_plan', 'enrich_apply', 'enrich_undo',
      'import_file', 'import_nested', 'import_nested_tags') THEN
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
      'organize_plan', coalesce(sum(f.count) FILTER (WHERE f.event = 'organize_plan'), 0),
      'organize_apply', coalesce(sum(f.count) FILTER (WHERE f.event = 'organize_apply'), 0),
      'organize_undo', coalesce(sum(f.count) FILTER (WHERE f.event = 'organize_undo'), 0),
      'enrich_plan', coalesce(sum(f.count) FILTER (WHERE f.event = 'enrich_plan'), 0),
      'enrich_apply', coalesce(sum(f.count) FILTER (WHERE f.event = 'enrich_apply'), 0),
      'enrich_undo', coalesce(sum(f.count) FILTER (WHERE f.event = 'enrich_undo'), 0),
      'import_file', coalesce(sum(f.count) FILTER (WHERE f.event = 'import_file'), 0),
      'import_nested', coalesce(sum(f.count) FILTER (WHERE f.event = 'import_nested'), 0),
      'import_nested_tags', coalesce(sum(f.count) FILTER (WHERE f.event = 'import_nested_tags'), 0),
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
