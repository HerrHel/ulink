-- 延续分批清理、锁和进度语义。每份快照的清单与正文同时写回。
BEGIN;
CREATE OR REPLACE FUNCTION public.purge_backup_step(p_uid text DEFAULT NULL, p_budget_ms integer DEFAULT 2000)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE
  v_clean jsonb; v_counts jsonb;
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
      v_clean := private.strip_backup_user(v_payload, v_uid);
      -- 只从清单中扣除本轮确实删除的数量，保留任何已有差额，让演练继续报告原有异常。
      IF jsonb_typeof(v_payload->'row_counts') = 'object' THEN
        SELECT jsonb_object_agg(k, CASE WHEN jsonb_typeof(c)='number'
            AND jsonb_typeof(v_payload->'tables'->k)='array' AND jsonb_typeof(v_clean->'tables'->k)='array'
          THEN to_jsonb(c::bigint - jsonb_array_length(v_payload->'tables'->k) + jsonb_array_length(v_clean->'tables'->k))
          ELSE c END)
        INTO v_counts FROM jsonb_each(v_payload->'row_counts') m(k,c);
        v_clean := jsonb_set(v_clean, '{row_counts}', coalesce(v_counts, '{}'::jsonb));
      END IF;
      UPDATE public.db_backup SET payload=v_clean, row_counts=v_clean->'row_counts',
        bytes=length(v_clean::text) WHERE id=v_id;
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
