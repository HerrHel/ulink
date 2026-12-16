-- AI 助手对话主干 + 个人记忆（自定义偏好）跨端云同步（2/3：ai_sync_push）
BEGIN;

CREATE OR REPLACE FUNCTION public.ai_sync_push(
  p_sessions jsonb DEFAULT '[]'::jsonb,
  p_profile  jsonb DEFAULT NULL
)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_uid              text := auth.uid();
  v_f                jsonb;
  v_max              integer;
  v_prev_sync        bigint := 0;
  v_now              bigint;
  v_item             jsonb;
  v_id               text;
  v_title            text;
  v_title_updated    bigint;
  v_turns            jsonb;
  v_created          bigint;
  v_updated          bigint;
  v_deleted          bigint;
  v_has_active_push  boolean := false;
  v_pruned_ids       jsonb := '[]'::jsonb;
  v_entries          jsonb;
  v_tombstones       jsonb;
  v_p_cleared        bigint;
  v_p_updated        bigint;
  v_existing_updated bigint;
  v_profile_conflict boolean := false;
BEGIN
  IF v_uid IS NULL OR length(trim(v_uid)) = 0 THEN
    RETURN '{"error":"unauthorized"}'::jsonb;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.user_security s
     WHERE s.user_id = v_uid AND s.banned_until IS NOT NULL AND s.banned_until > now()
  ) THEN
    RETURN '{"error":"banned"}'::jsonb;
  END IF;

  IF p_sessions IS NULL THEN
    p_sessions := '[]'::jsonb;
  END IF;
  IF jsonb_typeof(p_sessions) IS DISTINCT FROM 'array' OR jsonb_array_length(p_sessions) > 60 THEN
    RAISE EXCEPTION 'ai_sync_batch';
  END IF;
  IF p_profile IS NOT NULL AND jsonb_typeof(p_profile) IS DISTINCT FROM 'null' AND jsonb_typeof(p_profile) IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'ai_profile_payload';
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('ai_sync:' || v_uid));

  v_f := private._api_features(v_uid);
  v_max := GREATEST(1, coalesce((v_f->>'ai.sessions.max')::int, 10));

  SELECT GREATEST(
           coalesce((SELECT max(synced_at_num) FROM public.ai_chat_sessions WHERE user_id = v_uid), 0),
           coalesce((SELECT synced_at_num FROM public.ai_user_profiles WHERE user_id = v_uid), 0)
         )
    INTO v_prev_sync;

  v_now := GREATEST((extract(epoch FROM clock_timestamp()) * 1000)::bigint, v_prev_sync + 1);

  FOR v_item IN SELECT value FROM jsonb_array_elements(p_sessions) LOOP
    IF jsonb_typeof(v_item) IS DISTINCT FROM 'object' THEN
      RAISE EXCEPTION 'ai_session_payload';
    END IF;
    v_id := nullif(trim(coalesce(v_item->>'id', '')), '');
    IF v_id IS NULL OR length(v_id) > 120 THEN
      RAISE EXCEPTION 'ai_session_id';
    END IF;

    v_title := left(coalesce(v_item->>'title', ''), 120);
    v_title_updated := GREATEST(0, coalesce((v_item->>'titleUpdatedAt')::bigint, 0));
    v_created := GREATEST(0, coalesce((v_item->>'createdAt')::bigint, 0));
    v_updated := GREATEST(0, coalesce((v_item->>'updatedAt')::bigint, 0));
    v_deleted := CASE
                   WHEN v_item->'deletedAt' IS NULL OR jsonb_typeof(v_item->'deletedAt') = 'null' THEN NULL
                   ELSE GREATEST(0, (v_item->>'deletedAt')::bigint)
                 END;

    IF v_deleted IS NOT NULL THEN
      v_turns := '[]'::jsonb;
    ELSE
      IF jsonb_typeof(v_item->'turns') IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'ai_session_turns';
      END IF;
      v_turns := v_item->'turns';
      IF jsonb_array_length(v_turns) = 0 OR jsonb_array_length(v_turns) > 30 THEN
        RAISE EXCEPTION 'ai_session_turns_len';
      END IF;
      IF octet_length(v_turns::text) > 262144 THEN
        RAISE EXCEPTION 'ai_session_too_large';
      END IF;
      v_has_active_push := true;
    END IF;

    INSERT INTO public.ai_chat_sessions (
      user_id, id, title, title_updated_at, turns, created_at_num, updated_at_num, deleted_at, synced_at_num
    )
    VALUES (
      v_uid, v_id, v_title, v_title_updated, v_turns, v_created, v_updated, v_deleted, v_now
    )
    ON CONFLICT (user_id, id) DO UPDATE SET
      title = CASE
                WHEN EXCLUDED.title_updated_at > ai_chat_sessions.title_updated_at
                  OR EXCLUDED.updated_at_num > ai_chat_sessions.updated_at_num
                THEN EXCLUDED.title
                ELSE ai_chat_sessions.title
              END,
      title_updated_at = GREATEST(ai_chat_sessions.title_updated_at, EXCLUDED.title_updated_at),
      turns = CASE
                WHEN EXCLUDED.updated_at_num > ai_chat_sessions.updated_at_num
                  OR (
                    EXCLUDED.deleted_at IS NOT NULL
                    AND ai_chat_sessions.deleted_at IS NULL
                    AND EXCLUDED.updated_at_num >= ai_chat_sessions.updated_at_num
                  )
                THEN EXCLUDED.turns
                ELSE ai_chat_sessions.turns
              END,
      created_at_num = LEAST(ai_chat_sessions.created_at_num, EXCLUDED.created_at_num),
      updated_at_num = GREATEST(ai_chat_sessions.updated_at_num, EXCLUDED.updated_at_num),
      deleted_at = CASE
                     WHEN EXCLUDED.deleted_at IS NOT NULL AND EXCLUDED.updated_at_num >= ai_chat_sessions.updated_at_num
                     THEN EXCLUDED.deleted_at
                     WHEN EXCLUDED.deleted_at IS NULL AND EXCLUDED.updated_at_num > ai_chat_sessions.updated_at_num
                     THEN NULL
                     ELSE ai_chat_sessions.deleted_at
                   END,
      synced_at_num = EXCLUDED.synced_at_num
    WHERE EXCLUDED.updated_at_num > ai_chat_sessions.updated_at_num
       OR (EXCLUDED.title_updated_at > ai_chat_sessions.title_updated_at AND ai_chat_sessions.deleted_at IS NULL)
       OR (
         EXCLUDED.deleted_at IS NOT NULL
         AND ai_chat_sessions.deleted_at IS NULL
         AND EXCLUDED.updated_at_num >= ai_chat_sessions.updated_at_num
       );
  END LOOP;

  -- 按套餐上限保留最近 v_max 个有效会话：超出部分从云端窗口淘汰（非用户墓碑，不误删各端本地历史）
  IF v_has_active_push THEN
    WITH ranked AS (
      SELECT id, row_number() OVER (ORDER BY updated_at_num DESC, id DESC) AS rn
        FROM public.ai_chat_sessions
       WHERE user_id = v_uid AND deleted_at IS NULL
    ),
    pruned AS (
      DELETE FROM public.ai_chat_sessions s
       USING ranked r
       WHERE s.user_id = v_uid AND s.id = r.id AND r.rn > v_max
      RETURNING s.id
    )
    SELECT coalesce(jsonb_agg(id), '[]'::jsonb) INTO v_pruned_ids FROM pruned;
  END IF;

  -- 墓碑表只留最近 100 条，控制表体积
  WITH old_tombs AS (
    SELECT id, row_number() OVER (ORDER BY synced_at_num DESC, id DESC) AS rn
      FROM public.ai_chat_sessions
     WHERE user_id = v_uid AND deleted_at IS NOT NULL
  )
  DELETE FROM public.ai_chat_sessions s
   USING old_tombs o
   WHERE s.user_id = v_uid AND s.id = o.id AND o.rn > 100;

  IF p_profile IS NOT NULL AND jsonb_typeof(p_profile) = 'object' THEN
    IF octet_length(p_profile::text) > 32768 THEN
      RAISE EXCEPTION 'ai_profile_too_large';
    END IF;
    v_entries := coalesce(p_profile->'entries', '[]'::jsonb);
    v_tombstones := coalesce(p_profile->'tombstones', '[]'::jsonb);
    IF jsonb_typeof(v_entries) IS DISTINCT FROM 'array' OR jsonb_array_length(v_entries) > 30 THEN
      RAISE EXCEPTION 'ai_profile_entries';
    END IF;
    IF jsonb_typeof(v_tombstones) IS DISTINCT FROM 'array' OR jsonb_array_length(v_tombstones) > 60 THEN
      RAISE EXCEPTION 'ai_profile_tombstones';
    END IF;
    v_p_cleared := GREATEST(0, coalesce((p_profile->>'clearedAt')::bigint, 0));
    v_p_updated := GREATEST(0, coalesce((p_profile->>'updatedAt')::bigint, 0));

    SELECT updated_at_num INTO v_existing_updated
      FROM public.ai_user_profiles
     WHERE user_id = v_uid;

    IF v_existing_updated IS NOT NULL AND v_existing_updated > v_p_updated THEN
      v_profile_conflict := true;
    ELSE
      INSERT INTO public.ai_user_profiles (
        user_id, entries, tombstones, cleared_at, updated_at_num, synced_at_num
      )
      VALUES (
        v_uid, v_entries, v_tombstones, v_p_cleared, v_p_updated, v_now
      )
      ON CONFLICT (user_id) DO UPDATE SET
        entries = EXCLUDED.entries,
        tombstones = EXCLUDED.tombstones,
        cleared_at = EXCLUDED.cleared_at,
        updated_at_num = EXCLUDED.updated_at_num,
        synced_at_num = EXCLUDED.synced_at_num;
    END IF;
  END IF;

  RETURN jsonb_build_object(
    'ok', true,
    'cursor', v_now,
    'maxSessions', v_max,
    'prunedIds', v_pruned_ids,
    'profileConflict', v_profile_conflict
  );
END;
$$;

REVOKE ALL ON FUNCTION public.ai_sync_push(jsonb, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.ai_sync_push(jsonb, jsonb) TO authenticated;

COMMIT;
