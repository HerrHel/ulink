-- 线上后台「诊断」：某个用户的数据概况与时间线，由现存数据推算（不是操作日志）。
--
-- 只返回数量、时间、类型：不含书签 / 分组 / 分类的标题、网址、备注（报错原文与反馈原文本来就在后台可见）。
-- 同类记录前后相隔不超过 10 分钟的合并成一条。标 STABLE，PG 会拒绝其中的写入。
-- 异常判断在 cloudbase/_shared/admin-core.ts 的 diagnose()，这里只取数。

BEGIN;

CREATE OR REPLACE FUNCTION public.admin_diag(p_uid text)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = public
AS $$
  WITH u AS (
    -- 平台字段经 to_jsonb 取：平台改表时只会缺这一项，不会让整个查询失败
    SELECT sub, email, created_at, (to_jsonb(x) ->> 'last_login')::timestamptz AS last_login,
           (to_jsonb(x) ->> 'password_updated_at')::timestamptz AS password_at
      FROM auth.users x WHERE sub = p_uid
  ), raw AS (
    SELECT 'add' AS kind, 'bookmarks' AS item, '' AS note, created_at AS at FROM bookmarks WHERE user_id = p_uid
    UNION ALL SELECT 'trash', 'bookmarks', '', deleted_at FROM bookmarks WHERE user_id = p_uid AND deleted_at IS NOT NULL
    UNION ALL SELECT 'edit', 'bookmarks', '', updated_at FROM bookmarks
      WHERE user_id = p_uid AND deleted_at IS NULL AND updated_at > created_at + interval '1 minute'
    UNION ALL SELECT 'add', 'groups', '', created_at FROM sibling_groups WHERE user_id = p_uid
    UNION ALL SELECT 'trash', 'groups', '', deleted_at FROM sibling_groups WHERE user_id = p_uid AND deleted_at IS NOT NULL
    UNION ALL SELECT 'add', 'categories', '', created_at FROM categories WHERE user_id = p_uid
    UNION ALL SELECT 'trash', 'categories', '', deleted_at FROM categories WHERE user_id = p_uid AND deleted_at IS NOT NULL
    UNION ALL SELECT 'purge', CASE table_name WHEN 'sibling_groups' THEN 'groups' ELSE table_name END, '', deleted_at
      FROM deleted_item_graveyard WHERE user_id = p_uid
    UNION ALL SELECT 'ai', 'requests', '', created_at FROM usage_ledger WHERE user_id = p_uid AND metric = 'ai.chars' AND amount > 0
    -- 扣次登记只保留约一天
    UNION ALL SELECT 'ai', 'charges', '', created_at FROM private.ai_turn_charges WHERE uid = p_uid
    UNION ALL SELECT 'error', coalesce(component, ''), left(message, 200), created_at FROM error_logs WHERE user_id = p_uid
    UNION ALL SELECT 'order', status, plan_id, coalesce(paid_at, created_at) FROM orders WHERE user_id = p_uid
    -- 反馈不记账号，只能按留下的邮箱对上
    UNION ALL SELECT 'feedback', '', left(f.message, 200), f.created_at FROM feedback_messages f, u
      WHERE u.email <> '' AND lower(btrim(f.contact)) = lower(u.email)
    UNION ALL SELECT 'register', '', '', created_at FROM u
    UNION ALL SELECT 'login', '', '', last_login FROM u
    UNION ALL SELECT 'password', '', '', password_at FROM u
  ), marked AS (
    SELECT *, CASE WHEN at - lag(at) OVER w <= interval '10 minutes' THEN 0 ELSE 1 END AS fresh
      FROM raw WHERE at IS NOT NULL WINDOW w AS (PARTITION BY kind, item, note ORDER BY at)
  ), numbered AS (
    SELECT *, sum(fresh) OVER (PARTITION BY kind, item, note ORDER BY at) AS batch FROM marked
  ), events AS (
    SELECT kind, item, note, min(at) AS at, max(at) AS until, count(*) AS n
      FROM numbered GROUP BY kind, item, note, batch
  )
  SELECT jsonb_build_object(
    'created_at', u.created_at,
    'last_login', u.last_login,
    'last_active', (SELECT max(until) FROM events WHERE kind <> 'feedback'),
    'live',       (SELECT count(*) FROM bookmarks WHERE user_id = p_uid AND deleted_at IS NULL),
    'trashed',    (SELECT count(*) FROM bookmarks WHERE user_id = p_uid AND deleted_at IS NOT NULL),
    'purged',     (SELECT count(*) FROM deleted_item_graveyard WHERE user_id = p_uid AND table_name = 'bookmarks'),
    'noted',      (SELECT count(*) FROM bookmarks WHERE user_id = p_uid AND deleted_at IS NULL AND btrim(coalesce(notes, '')) <> ''),
    'tagged',     (SELECT count(*) FROM bookmarks WHERE user_id = p_uid AND deleted_at IS NULL AND attributes::text LIKE '%true%'),
    'groups',     (SELECT count(*) FROM sibling_groups WHERE user_id = p_uid AND deleted_at IS NULL),
    'categories', (SELECT count(*) FROM categories WHERE user_id = p_uid AND deleted_at IS NULL),
    'trial_used', (SELECT coalesce(max(used), 0) FROM ai_trial_usage WHERE user_id = p_uid),
    'trial_limit', _ai_trial_limit(p_uid),
    'pro',        _is_paid_entitlement(resolve_entitlement(p_uid)),
    'errors7',    (SELECT count(*) FROM error_logs WHERE user_id = p_uid AND created_at > now() - interval '7 days'),
    -- 同一次提问在前一笔还没用满（12 个请求 / 10 分钟）时又扣一笔，正常不会发生
    'dup_charges', (SELECT count(*) FROM private.ai_turn_charges a WHERE a.uid = p_uid AND EXISTS (
        SELECT 1 FROM private.ai_turn_charges b WHERE b.uid = a.uid AND b.turn_id = a.turn_id AND b.id < a.id
           AND b.used < 12 AND b.live > 0 AND b.created_at > a.created_at - interval '10 minutes')),
    -- 任意 1 分钟内最多扣了几次：编号不同的重复扣次靠它发现
    'fast_charges', (SELECT coalesce(max(n), 0) FROM (SELECT count(*) OVER (ORDER BY created_at
        RANGE BETWEEN interval '1 minute' PRECEDING AND CURRENT ROW) AS n FROM private.ai_turn_charges WHERE uid = p_uid) x),
    'total_events', (SELECT count(*) FROM events),
    'events',     (SELECT coalesce(jsonb_agg(to_jsonb(e) ORDER BY e.until DESC, e.kind), '[]'::jsonb)
                     FROM (SELECT * FROM events ORDER BY until DESC, kind LIMIT 100) e)
  ) FROM u;
$$;

-- 新函数默认 PUBLIC 可执行，必须同批收回
REVOKE ALL ON FUNCTION public.admin_diag(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_diag(text) TO service_role;

COMMENT ON FUNCTION public.admin_diag(text) IS '仅 service_role：线上后台的用户诊断取数。STABLE，不可写。';

COMMIT;
