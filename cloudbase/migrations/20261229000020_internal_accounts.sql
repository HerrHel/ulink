-- 后台统计只算真实用户：排除内部账号（站长自己的号与测试号），已注销的单列（2026-12-29）
--
-- 排除：注册、会员、用过云同步、AI 用量、转化统计里的注册与付费、按注册周的统计，以及默认的用户列表。
-- 不排除：收入与异常收款（账目要完整）、报错、反馈、封禁名单；匿名转化计数不带账号，也无法扣除。
-- 已注销：数据已清空、登录记录还没人工删除的账号（private.closed_accounts 有登记）。不算现有用户，默认列表不显示；
--   转化统计里的注册与按注册周的统计仍算上，因为确实注册过（书签已删，会计入「没存过」）。
-- admin_read / admin_write / admin_funnel 其余部分与 20261226000017、20261226000018、20261229000010 逐字相同；
-- 单批 SQL 限 10KB，admin_read / admin_write 分在 20261229000021、20261229000022。

BEGIN;

CREATE TABLE IF NOT EXISTS private.internal_accounts (
  uid       text PRIMARY KEY,
  marked_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE private.internal_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.internal_accounts FROM PUBLIC, anon, authenticated;
COMMENT ON TABLE private.internal_accounts IS '后台标记的内部账号，统计里排除；只由后台读写，不影响账号本身的任何权益';

-- 账号注销时一并去掉标记，不留账号标识
CREATE OR REPLACE FUNCTION private.drop_internal_mark()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = private AS $$
BEGIN
  DELETE FROM private.internal_accounts WHERE private.uid_hash(uid) = NEW.uid_hash;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION private.drop_internal_mark() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS drop_internal_mark ON private.closed_accounts;
CREATE TRIGGER drop_internal_mark AFTER INSERT ON private.closed_accounts
  FOR EACH ROW EXECUTE FUNCTION private.drop_internal_mark();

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
        WHERE (u.created_at AT TIME ZONE 'Asia/Shanghai')::date >= w.from_day AND u.sub NOT IN (SELECT uid FROM private.internal_accounts)),
      'paid', (SELECT count(DISTINCT o.user_id) FROM public.orders o
        WHERE o.channel IN ('wechat', 'alipay') AND o.status = 'paid'
          AND (o.paid_at AT TIME ZONE 'Asia/Shanghai')::date >= w.from_day
          AND o.user_id NOT IN (SELECT uid FROM private.internal_accounts))) AS j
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
      AND u.sub NOT IN (SELECT uid FROM private.internal_accounts)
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
