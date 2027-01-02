-- 线上后台「诊断」的时间线写明改了什么：对比 data_history 里相邻两份快照，只返回改动的项目名与条数。
--
-- 相对 20261225000003 的变化：
--   · change  取代大部分「修改」：fields = {项目: 条数}，ai = 前 10 分钟到后 2 分钟内有过 AI 请求（只是推测）；
--   · restore 从回收站恢复；后来又恢复的删除也能看到；
--   · resync  重新上传但内容没变，以前也算成「修改」；不算用户活跃；
--   · edit    只剩对不上快照、说不清改了什么的；反馈改为优先按账号对上。
-- 仍不返回标题、网址、备注等内容。加密的备注 / 账号每次上传密文都不同，比不出来，不算改动。
-- 回滚：重新执行 20261225000003。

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
  ), snaps AS MATERIALIZED (
    SELECT id, item_id, CASE item_type WHEN 'group' THEN 'groups' ELSE 'bookmarks' END AS item, created_at AS at, data,
           lag(data) OVER (PARTITION BY item_type, item_id ORDER BY created_at, id) AS prev
      FROM data_history WHERE user_id = p_uid
  ), diffs AS MATERIALIZED (
    SELECT s.id, s.item_id, s.item, s.at, k.field, v.new <> '' AS filled,
           k.field IN ('notes', 'account') AND v.new ~ c.cipher AND v.old ~ c.cipher AS sealed
      FROM snaps s
      CROSS JOIN (VALUES ('title', 'title'), ('name', 'title'), ('url', 'url'), ('icon', 'icon'), ('notes', 'notes'),
        ('username', 'account'), ('password', 'account'), ('categoryId', 'category'), ('parentId', 'parent'), ('order', 'order'),
        ('attributes', 'tags'), ('pinnedAt', 'pin'), ('bookmarkIds', 'members'), ('isPublic', 'share'), ('deletedAt', 'deleted')) k(key, field)
      CROSS JOIN (VALUES ('^[A-Za-z0-9+/=]{8,}[.][A-Za-z0-9+/=]{8,}[.][A-Za-z0-9+/=]+$')) c(cipher)
      CROSS JOIN LATERAL (SELECT
        CASE WHEN s.data ->> k.key IN ('{}', '[]', 'false') THEN '' ELSE coalesce(s.data ->> k.key, '') END AS new,
        CASE WHEN s.prev ->> k.key IN ('{}', '[]', 'false') THEN '' ELSE coalesce(s.prev ->> k.key, '') END AS old) v
     WHERE s.prev IS NOT NULL AND v.new <> v.old
  ), moves AS (
    SELECT CASE WHEN field <> 'deleted' THEN 'change' WHEN filled THEN 'trash' ELSE 'restore' END AS kind,
           item, CASE WHEN field <> 'deleted' THEN field END AS field, item_id, id, at
      FROM diffs d
     WHERE NOT sealed
       -- 现在仍在回收站的，下面按 deleted_at 计，不重复
       AND NOT (field = 'deleted' AND filled AND (
         EXISTS (SELECT 1 FROM bookmarks b WHERE b.user_id = p_uid AND b.id::text = d.item_id AND b.deleted_at IS NOT NULL)
         OR EXISTS (SELECT 1 FROM sibling_groups g WHERE g.user_id = p_uid AND g.id::text = d.item_id AND g.deleted_at IS NOT NULL)))
    UNION ALL
    SELECT 'resync', item, NULL, item_id, id, at FROM snaps s
     WHERE prev IS NOT NULL AND NOT EXISTS (SELECT 1 FROM diffs d WHERE d.id = s.id)
  ), raw AS (
    SELECT 'add' AS kind, 'bookmarks' AS item, '' AS note, created_at AS at, NULL::text AS field, NULL::text AS ref FROM bookmarks WHERE user_id = p_uid
    UNION ALL SELECT kind, item, '', at, field, item_id FROM moves
    UNION ALL SELECT 'trash', 'bookmarks', '', deleted_at, NULL, NULL FROM bookmarks WHERE user_id = p_uid AND deleted_at IS NOT NULL
    UNION ALL SELECT 'edit', 'bookmarks', '', updated_at, NULL, NULL FROM bookmarks
      WHERE user_id = p_uid AND deleted_at IS NULL AND updated_at > created_at + interval '1 minute'
       AND NOT EXISTS (SELECT 1 FROM moves m WHERE m.item = 'bookmarks' AND m.item_id = bookmarks.id::text
         AND m.at BETWEEN updated_at - interval '5 minutes' AND updated_at + interval '5 minutes')
    UNION ALL SELECT 'add', 'groups', '', created_at, NULL, NULL FROM sibling_groups WHERE user_id = p_uid
    UNION ALL SELECT 'trash', 'groups', '', deleted_at, NULL, NULL FROM sibling_groups WHERE user_id = p_uid AND deleted_at IS NOT NULL
    UNION ALL SELECT 'add', 'categories', '', created_at, NULL, NULL FROM categories WHERE user_id = p_uid
    UNION ALL SELECT 'trash', 'categories', '', deleted_at, NULL, NULL FROM categories WHERE user_id = p_uid AND deleted_at IS NOT NULL
    UNION ALL SELECT 'purge', CASE table_name WHEN 'sibling_groups' THEN 'groups' ELSE table_name END, '', deleted_at, NULL, NULL
      FROM deleted_item_graveyard WHERE user_id = p_uid
    UNION ALL SELECT 'ai', 'requests', '', created_at, NULL, NULL FROM usage_ledger WHERE user_id = p_uid AND metric = 'ai.chars' AND amount > 0
    -- 扣次登记只保留约一天
    UNION ALL SELECT 'ai', 'charges', '', created_at, NULL, NULL FROM private.ai_turn_charges WHERE uid = p_uid
    UNION ALL SELECT 'error', coalesce(component, ''), left(message, 200), created_at, NULL, NULL FROM error_logs WHERE user_id = p_uid
    UNION ALL SELECT 'order', status, plan_id, coalesce(paid_at, created_at), NULL, NULL FROM orders WHERE user_id = p_uid
    -- 登录时提交的按账号对上；没登录的只能按留下的邮箱
    UNION ALL SELECT 'feedback', '', left(f.message, 200), f.created_at, NULL, NULL FROM feedback_messages f, u
      WHERE EXISTS (SELECT 1 FROM private.feedback_threads t WHERE t.feedback_id = f.id AND t.user_id = p_uid)
         OR (u.email <> '' AND lower(btrim(f.contact)) = lower(u.email))
    UNION ALL SELECT 'register', '', '', created_at, NULL, NULL FROM u
    UNION ALL SELECT 'login', '', '', last_login, NULL, NULL FROM u
    UNION ALL SELECT 'password', '', '', password_at, NULL, NULL FROM u
  ), marked AS (
    SELECT *, CASE WHEN at - lag(at) OVER w <= interval '10 minutes' THEN 0 ELSE 1 END AS fresh
      FROM raw WHERE at IS NOT NULL WINDOW w AS (PARTITION BY kind, item, note ORDER BY at)
  ), numbered AS (
    SELECT *, sum(fresh) OVER (PARTITION BY kind, item, note ORDER BY at) AS batch FROM marked
  ), events AS (
    -- 来自快照的按「哪一条」去重：一条书签一次改三项仍是 1 条
    SELECT kind, item, note, batch, min(at) AS at, max(at) AS until, count(DISTINCT ref) + count(*) FILTER (WHERE ref IS NULL) AS n
      FROM numbered GROUP BY kind, item, note, batch
  ), parts AS (
    SELECT item, batch, jsonb_object_agg(field, n) AS fields
      FROM (SELECT item, batch, field, count(DISTINCT ref) AS n FROM numbered WHERE kind = 'change' GROUP BY item, batch, field) x
     GROUP BY item, batch
  )
  SELECT jsonb_build_object(
    'created_at', u.created_at,
    'last_login', u.last_login,
    'last_active', (SELECT max(until) FROM events WHERE kind NOT IN ('feedback', 'resync')),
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
    'events',     (SELECT coalesce(jsonb_agg(to_jsonb(e) - 'batch' || CASE WHEN e.kind = 'change' THEN jsonb_build_object('fields', p.fields, 'ai',
                       p.fields ?| ARRAY['notes', 'tags', 'category', 'title'] AND EXISTS (SELECT 1 FROM usage_ledger l WHERE l.user_id = p_uid
                         AND l.metric = 'ai.chars' AND l.amount > 0 AND l.created_at BETWEEN e.at - interval '10 minutes' AND e.until + interval '2 minutes'))
                       ELSE '{}'::jsonb END ORDER BY e.until DESC, e.kind), '[]'::jsonb)
                     FROM (SELECT * FROM events ORDER BY until DESC, kind LIMIT 100) e
                     LEFT JOIN parts p ON e.kind = 'change' AND p.item = e.item AND p.batch = e.batch)
  ) FROM u;
$$;

-- 新函数默认 PUBLIC 可执行，必须同批收回
REVOKE ALL ON FUNCTION public.admin_diag(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_diag(text) TO service_role;

COMMENT ON FUNCTION public.admin_diag(text) IS '仅 service_role：线上后台的用户诊断取数。STABLE，不可写。';

COMMIT;
