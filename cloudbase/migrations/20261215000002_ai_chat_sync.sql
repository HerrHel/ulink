-- AI 助手对话主干 + 个人记忆（自定义偏好）跨端云同步（1/3：表结构、RLS、套餐额度、pull / wipe）
--
-- 设计要点：
-- 1. 仅存脱敏裁剪后的对话主干（ai_chat_sessions）与个人记忆（ai_user_profiles），
--    不存冗长思考链/后台提示词，私密空间会话绝不入库。
-- 2. 两张表 ENABLE + FORCE RLS 且 REVOKE ALL，客户端统一经 SECURITY DEFINER RPC 读写，
--    在服务端强制执行套餐会话保留上限（plans.features['ai.sessions.max']：免费 10 / PRO 50）、
--    单会话体积限制与单用户事务级咨询锁。
-- 3. 拆为 3 份 ≤10KB 迁移以满足 tcb db execute 单批上限。

BEGIN;

-- ═══ 1. 表结构与强制 RLS ═══
CREATE TABLE IF NOT EXISTS public.ai_chat_sessions (
  user_id          text NOT NULL,
  id               text NOT NULL,
  title            text NOT NULL DEFAULT '',
  title_updated_at bigint NOT NULL DEFAULT 0,
  turns            jsonb NOT NULL DEFAULT '[]'::jsonb,
  created_at_num   bigint NOT NULL DEFAULT 0,
  updated_at_num   bigint NOT NULL DEFAULT 0,
  deleted_at       bigint,
  synced_at_num    bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, id)
);

CREATE INDEX IF NOT EXISTS idx_ai_chat_sessions_user_sync
  ON public.ai_chat_sessions (user_id, synced_at_num);

CREATE INDEX IF NOT EXISTS idx_ai_chat_sessions_user_active
  ON public.ai_chat_sessions (user_id, updated_at_num DESC)
  WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS public.ai_user_profiles (
  user_id        text PRIMARY KEY,
  entries        jsonb NOT NULL DEFAULT '[]'::jsonb,
  tombstones     jsonb NOT NULL DEFAULT '[]'::jsonb,
  cleared_at     bigint NOT NULL DEFAULT 0,
  updated_at_num bigint NOT NULL DEFAULT 0,
  synced_at_num  bigint NOT NULL DEFAULT 0
);

ALTER TABLE public.ai_chat_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_chat_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE public.ai_user_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.ai_user_profiles FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS ai_chat_sessions_own ON public.ai_chat_sessions;
CREATE POLICY ai_chat_sessions_own ON public.ai_chat_sessions
  FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

DROP POLICY IF EXISTS ai_user_profiles_own ON public.ai_user_profiles;
CREATE POLICY ai_user_profiles_own ON public.ai_user_profiles
  FOR ALL TO authenticated
  USING (auth.uid() = user_id)
  WITH CHECK (auth.uid() = user_id);

-- 强制经定义者 RPC 访问，防止绕过套餐会话上限与体积校验
REVOKE ALL ON public.ai_chat_sessions, public.ai_user_profiles FROM PUBLIC, anon, authenticated;

-- ═══ 2. 套餐权益：免费保留最近 10 个同步会话，PRO 保留 50 个 ═══
UPDATE public.plans
   SET features = features || '{"ai.sessions.max": 10}'::jsonb,
       updated_at = now()
 WHERE id = 'free'
   AND NOT (features @> '{"ai.sessions.max": 10}'::jsonb);

UPDATE public.plans
   SET features = features || '{"ai.sessions.max": 50}'::jsonb,
       updated_at = now()
 WHERE id IN ('plus_monthly', 'pro_quarterly', 'plus_yearly')
   AND NOT (features @> '{"ai.sessions.max": 50}'::jsonb);

-- ═══ 3. 同步 RPC：拉取 / 清空 ═══
CREATE OR REPLACE FUNCTION public.ai_sync_pull(p_since bigint DEFAULT 0)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_uid      text := auth.uid();
  v_since    bigint := GREATEST(0, coalesce(p_since, 0));
  v_f        jsonb;
  v_max      integer;
  v_sessions jsonb;
  v_profile  jsonb;
  v_cursor   bigint := v_since;
  v_s_max    bigint := 0;
  v_p_sync   bigint := 0;
BEGIN
  IF v_uid IS NULL OR length(trim(v_uid)) = 0 THEN
    RETURN '{"error":"unauthorized"}'::jsonb;
  END IF;

  v_f := private._api_features(v_uid);
  v_max := GREATEST(1, coalesce((v_f->>'ai.sessions.max')::int, 10));

  WITH picked AS (
    SELECT id, title, title_updated_at, turns, created_at_num, updated_at_num, deleted_at, synced_at_num
      FROM public.ai_chat_sessions
     WHERE user_id = v_uid
       AND synced_at_num > v_since
     ORDER BY (deleted_at IS NOT NULL) ASC, updated_at_num DESC, id DESC
     LIMIT 200
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
           'id', id,
           'title', title,
           'titleUpdatedAt', title_updated_at,
           'turns', turns,
           'createdAt', created_at_num,
           'updatedAt', updated_at_num,
           'deletedAt', deleted_at,
           'syncedAt', synced_at_num
         ) ORDER BY updated_at_num DESC, id DESC), '[]'::jsonb),
         coalesce(max(synced_at_num), 0)
    INTO v_sessions, v_s_max
    FROM picked;

  SELECT CASE
           WHEN v_since = 0 OR synced_at_num > v_since THEN jsonb_build_object(
             'version', 1,
             'entries', entries,
             'tombstones', tombstones,
             'clearedAt', cleared_at,
             'updatedAt', updated_at_num,
             'syncedAt', synced_at_num
           )
           ELSE NULL
         END,
         synced_at_num
    INTO v_profile, v_p_sync
    FROM public.ai_user_profiles
   WHERE user_id = v_uid;

  v_cursor := GREATEST(v_since, coalesce(v_s_max, 0), coalesce(v_p_sync, 0));

  RETURN jsonb_build_object(
    'cursor', v_cursor,
    'maxSessions', v_max,
    'sessions', v_sessions,
    'profile', v_profile
  );
END;
$$;

CREATE OR REPLACE FUNCTION public.ai_sync_wipe(p_scope text DEFAULT 'all')
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, private
AS $$
DECLARE
  v_uid text := auth.uid();
  v_s   integer := 0;
  v_p   integer := 0;
BEGIN
  IF v_uid IS NULL OR length(trim(v_uid)) = 0 THEN
    RETURN '{"error":"unauthorized"}'::jsonb;
  END IF;

  PERFORM pg_advisory_xact_lock(hashtext('ai_sync:' || v_uid));

  IF coalesce(p_scope, 'all') IN ('all', 'sessions') THEN
    DELETE FROM public.ai_chat_sessions WHERE user_id = v_uid;
    GET DIAGNOSTICS v_s = ROW_COUNT;
  END IF;
  IF coalesce(p_scope, 'all') IN ('all', 'profile') THEN
    DELETE FROM public.ai_user_profiles WHERE user_id = v_uid;
    GET DIAGNOSTICS v_p = ROW_COUNT;
  END IF;

  RETURN jsonb_build_object('ok', true, 'sessionsDeleted', v_s, 'profilesDeleted', v_p);
END;
$$;

REVOKE ALL ON FUNCTION
  public.ai_sync_pull(bigint),
  public.ai_sync_wipe(text)
  FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION
  public.ai_sync_pull(bigint),
  public.ai_sync_wipe(text)
  TO authenticated;

COMMIT;
