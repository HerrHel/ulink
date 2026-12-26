-- 依赖 20261226000013 / 000014（purge_user_data 在 000014 版本上加一行）
-- 备份补 private 表；笔记图片改为组删除 35 天后由 maintenance 清理（备份保留 30 天，期间恢复仍有图）
BEGIN;

-- 只登记「本机主动彻底删除」的组。移入私密空间也会在云端删组，但图片仍在用，客户端不登记。
CREATE TABLE IF NOT EXISTS private.group_image_queue (
  user_id   text NOT NULL,
  group_id  text NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, group_id)
);
ALTER TABLE private.group_image_queue ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.group_image_queue FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.queue_group_image_delete(p_group_id text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private AS $$
BEGIN
  IF auth.uid() IS NULL OR p_group_id IS NULL OR length(p_group_id) NOT BETWEEN 1 AND 128 THEN RETURN; END IF;
  -- 单账号上限，防灌表
  IF (SELECT count(*) FROM private.group_image_queue WHERE user_id = auth.uid()) >= 5000 THEN RETURN; END IF;
  INSERT INTO private.group_image_queue (user_id, group_id) VALUES (auth.uid(), p_group_id)
  ON CONFLICT (user_id, group_id) DO UPDATE SET queued_at = now();
END $$;
REVOKE ALL ON FUNCTION public.queue_group_image_delete(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.queue_group_image_delete(text) TO authenticated;

-- 组又出现了（恢复 / 重新导入）就撤销登记
CREATE OR REPLACE FUNCTION private.unqueue_group_images()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = private AS $$
BEGIN
  DELETE FROM private.group_image_queue WHERE user_id = NEW.user_id AND group_id = NEW.id;
  RETURN NULL;
END $$;
REVOKE ALL ON FUNCTION private.unqueue_group_images() FROM PUBLIC, anon, authenticated;
DROP TRIGGER IF EXISTS trg_sibling_groups_unqueue_images ON public.sibling_groups;
CREATE TRIGGER trg_sibling_groups_unqueue_images AFTER INSERT ON public.sibling_groups
  FOR EACH ROW EXECUTE FUNCTION private.unqueue_group_images();

CREATE OR REPLACE FUNCTION public.list_deleted_group_images(p_keep_days integer DEFAULT 35)
RETURNS text[] LANGUAGE plpgsql SECURITY DEFINER SET search_path = storage, public, private AS $$
DECLARE v_paths text[];
BEGIN
  -- 组还在（整库恢复时触发器停用）或目录已清空的登记，删掉
  DELETE FROM private.group_image_queue q
   WHERE EXISTS (SELECT 1 FROM public.sibling_groups g WHERE g.user_id = q.user_id AND g.id = q.group_id)
      OR (q.queued_at < now() - interval '35 days' AND NOT EXISTS (
            SELECT 1 FROM storage.objects o WHERE o.bucket_id = 'group-images'
              AND starts_with(o.name, q.user_id || '/' || q.group_id || '/')));
  SELECT coalesce(array_agg(name), ARRAY[]::text[]) INTO v_paths FROM (
    SELECT o.name FROM private.group_image_queue q
      JOIN storage.objects o ON o.bucket_id = 'group-images'
       AND starts_with(o.name, q.user_id || '/' || q.group_id || '/')
     WHERE q.queued_at < now() - make_interval(days => greatest(coalesce(p_keep_days, 35), 31))
       -- 别的笔记引用着同一张图（复制粘贴过去的）就留下
       AND NOT EXISTS (SELECT 1 FROM public.sibling_groups g
                        WHERE g.user_id = q.user_id AND strpos(coalesce(g.notes, ''), o.name) > 0)
     ORDER BY q.queued_at LIMIT 200) t;
  RETURN v_paths;
END $$;
REVOKE ALL ON FUNCTION public.list_deleted_group_images(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_deleted_group_images(integer) TO service_role;

-- 注销账号：已删组的图片还没到期，笔记里也查不到，按用户目录一并列出
CREATE OR REPLACE FUNCTION public.list_user_image_paths(p_uid text)
RETURNS text[] LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public AS $$
DECLARE v_paths text[];
BEGIN
  IF p_uid IS NULL OR length(trim(p_uid)) = 0 THEN RETURN ARRAY[]::text[]; END IF;
  SELECT coalesce(array_agg(DISTINCT p), ARRAY[]::text[]) INTO v_paths FROM (
    SELECT m[1] AS p FROM public.sibling_groups sg
      CROSS JOIN LATERAL regexp_matches(coalesce(sg.notes, ''), '/object/public/group-images/([^"''\s>]+)', 'g') AS m
     WHERE sg.user_id = p_uid
    UNION ALL
    SELECT o.name FROM storage.objects o WHERE o.bucket_id = 'group-images' AND starts_with(o.name, p_uid || '/')
  ) t;
  RETURN v_paths;
END $$;
REVOKE ALL ON FUNCTION public.list_user_image_paths(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.list_user_image_paths(text) TO service_role;

-- 账号注销时，备份里的 private_tables 也要清掉
CREATE OR REPLACE FUNCTION private.purge_backup_rows_for_user(p_uid text)
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE
  v_rec record; v_key text; v_tbl text; v_arr jsonb; v_rows jsonb; v_payload jsonb;
BEGIN
  FOR v_rec IN SELECT id, payload FROM public.db_backup LOOP
    v_payload := v_rec.payload;
    FOREACH v_key IN ARRAY ARRAY['tables', 'private_tables'] LOOP
      IF coalesce(jsonb_typeof(v_rec.payload -> v_key), '') <> 'object' THEN CONTINUE; END IF;
      FOR v_tbl IN SELECT jsonb_object_keys(v_rec.payload -> v_key) LOOP
        v_arr := v_rec.payload -> v_key -> v_tbl;
        IF coalesce(jsonb_typeof(v_arr), '') <> 'array' THEN CONTINUE; END IF;
        SELECT coalesce(jsonb_agg(e.value), '[]'::jsonb) INTO v_rows
          FROM jsonb_array_elements(v_arr) AS e(value)
         WHERE NOT (coalesce(e.value ->> 'user_id', '') = p_uid
                 OR coalesce(e.value ->> 'uid', '') = p_uid
                 OR coalesce(e.value ->> 'cb_sub', '') = p_uid);
        v_payload := jsonb_set(v_payload, ARRAY[v_key, v_tbl], v_rows, false);
      END LOOP;
    END LOOP;
    UPDATE public.db_backup SET payload = v_payload WHERE id = v_rec.id;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION private.purge_backup_rows_for_user(text) FROM PUBLIC, anon, authenticated;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
