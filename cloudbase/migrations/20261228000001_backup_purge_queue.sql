-- 备份里的已注销账号改为分批清理（2026-12-28）
-- 原 private.purge_backup_rows_for_user 在注销事务里逐份重写全部每日备份，且每张表都复制一遍
-- 整份内容：线上 31 份备份要 10.7 秒，数据接口等不到就断开、整个注销回滚，用户怎么试都失败。
-- 改为：注销时只登记到队列，account 云函数随后分批清理，没清完的由每日 maintenance 继续。
-- 队列行存账号标识，清完即删；备份保留 30 天，不会有清不到的旧备份。
BEGIN;

CREATE TABLE IF NOT EXISTS private.backup_purge_queue (
  user_id   text PRIMARY KEY,
  next_id   bigint NOT NULL DEFAULT 0,  -- 已处理到的 db_backup.id
  queued_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON private.backup_purge_queue FROM PUBLIC, anon, authenticated;

-- 去掉一份备份里某账号的行；只重写确实含有该账号的表，其余原样保留
CREATE OR REPLACE FUNCTION private.strip_backup_user(p_payload jsonb, p_uid text)
RETURNS jsonb LANGUAGE plpgsql IMMUTABLE SET search_path = public, private
AS $$
DECLARE v_key text; v_sec jsonb;
BEGIN
  FOREACH v_key IN ARRAY ARRAY['tables', 'private_tables'] LOOP
    IF coalesce(jsonb_typeof(p_payload -> v_key), '') <> 'object' THEN CONTINUE; END IF;
    SELECT jsonb_object_agg(s.key, CASE
        WHEN jsonb_typeof(s.value) = 'array' AND position(p_uid IN s.value::text) > 0 THEN (
          SELECT coalesce(jsonb_agg(e.value ORDER BY e.ord), '[]'::jsonb)
            FROM jsonb_array_elements(s.value) WITH ORDINALITY AS e(value, ord)
           WHERE NOT (coalesce(e.value ->> 'user_id', '') = p_uid
                   OR coalesce(e.value ->> 'uid', '') = p_uid
                   OR coalesce(e.value ->> 'cb_sub', '') = p_uid))
        ELSE s.value END)
      INTO v_sec FROM jsonb_each(p_payload -> v_key) AS s;
    p_payload := jsonb_set(p_payload, ARRAY[v_key], coalesce(v_sec, '{}'::jsonb), false);
  END LOOP;
  RETURN p_payload;
END;
$$;
REVOKE ALL ON FUNCTION private.strip_backup_user(jsonb, text) FROM PUBLIC, anon, authenticated;

-- 清一批：到时间就停，记下进度。p_uid 为空时取排队最久的账号。
-- 返回 more：还有没清完的（指定账号时只看该账号）
CREATE OR REPLACE FUNCTION public.purge_backup_step(p_uid text DEFAULT NULL, p_budget_ms integer DEFAULT 2000)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE
  v_start timestamptz := clock_timestamp();
  v_uid text; v_id bigint; v_payload jsonb; v_done boolean := false;
BEGIN
  SELECT user_id, next_id INTO v_uid, v_id FROM private.backup_purge_queue
   WHERE p_uid IS NULL OR user_id = p_uid
   ORDER BY queued_at LIMIT 1 FOR UPDATE SKIP LOCKED;
  IF v_uid IS NULL THEN RETURN jsonb_build_object('more', false); END IF;

  LOOP
    SELECT min(id) INTO v_id FROM public.db_backup WHERE id > v_id;
    IF v_id IS NULL THEN v_done := true; EXIT; END IF;
    SELECT payload INTO v_payload FROM public.db_backup WHERE id = v_id FOR UPDATE;
    IF position(v_uid IN v_payload::text) > 0 THEN
      UPDATE public.db_backup SET payload = private.strip_backup_user(v_payload, v_uid) WHERE id = v_id;
    END IF;
    UPDATE private.backup_purge_queue SET next_id = v_id WHERE user_id = v_uid;
    EXIT WHEN clock_timestamp() - v_start >= make_interval(secs => p_budget_ms / 1000.0);
  END LOOP;

  IF v_done THEN DELETE FROM private.backup_purge_queue WHERE user_id = v_uid; END IF;
  RETURN jsonb_build_object('more', EXISTS (
    SELECT 1 FROM private.backup_purge_queue WHERE p_uid IS NULL OR user_id = p_uid));
END;
$$;
REVOKE ALL ON FUNCTION public.purge_backup_step(text, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.purge_backup_step(text, integer) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
