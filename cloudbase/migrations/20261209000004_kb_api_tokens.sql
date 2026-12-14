-- 开放 API / 远程 MCP（P1 云轨只读）第 1 批：个人访问令牌表 + 用户自助创建 / 列出 / 吊销
-- （tcb db execute 单批 ≤ 10KB，拆为 000004 / 000005 两批，须按序执行）
--
-- 设计：docs/MCP_OPEN_API_DESIGN.md §2、§4。kb-api 云函数用 PAT（个人访问令牌）认证，
-- 不复用 CloudBase 登录会话（refresh_token 外泄 = 整个账号外泄；PAT 可限权、可吊销、可单独限流）。
--
-- 安全边界：
-- - 令牌只存 sha256 哈希（private schema，API 角色不可见）；明文只在创建时返回一次。
-- - 数据 RPC 只授予 service_role，p_uid 只来自 api_resolve_token 的校验结果；
--   **SELECT 列表里就没有** username / password / share_password_hash（不是查出来再删）。
-- - 权益：api.access 为真才放行，api.requests.daily 按账号时区自然日计数（与其他每日额度同口径），
--   另有按令牌的分钟级限流，防单个泄露令牌打满全局。
--
-- 本迁移**不改 plans.features**：执行点先上线，kb-api 部署后再由 20261209000005 写入套餐权益
--（「先有执行点再展示」，docs/QUOTA_ENFORCEMENT.md）。在那之前所有账号 api.access 缺省为假。

BEGIN;

-- ═══ 1. 令牌表 ═══
CREATE TABLE IF NOT EXISTS private.api_tokens (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id      text NOT NULL,
  token_hash   text NOT NULL UNIQUE,
  token_prefix text NOT NULL,
  label        text NOT NULL DEFAULT '',
  scopes       text[] NOT NULL DEFAULT ARRAY['kb:read'],
  created_at   timestamptz NOT NULL DEFAULT now(),
  expires_at   timestamptz NOT NULL,
  last_used_at timestamptz,
  revoked_at   timestamptz
);
CREATE INDEX IF NOT EXISTS idx_api_tokens_user ON private.api_tokens (user_id);

-- ═══ 2. 内部：取账号当前生效的权益 features（过期 / 退款回落免费档） ═══
CREATE OR REPLACE FUNCTION private._api_features(p_uid text)
RETURNS jsonb LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE v_ent jsonb; v_f jsonb;
BEGIN
  v_ent := public.resolve_entitlement(p_uid);
  IF v_ent IS NULL OR coalesce(v_ent->>'status', '') IN ('expired', 'refunded') THEN
    SELECT features INTO v_f FROM public.plans WHERE id = 'free';
    RETURN coalesce(v_f, '{}'::jsonb);
  END IF;
  RETURN coalesce(v_ent->'features', '{}'::jsonb);
END;
$$;
REVOKE ALL ON FUNCTION private._api_features(text) FROM PUBLIC;

-- ═══ 3. 用户自助：创建 / 列出 / 吊销令牌（authenticated，一律取 auth.uid()） ═══
CREATE OR REPLACE FUNCTION public.create_my_api_token(p_label text DEFAULT '', p_days integer DEFAULT 90)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE
  v_uid text := auth.uid();
  v_f jsonb; v_max integer; v_active integer;
  v_token text; v_id uuid; v_exp timestamptz;
BEGIN
  IF v_uid IS NULL OR length(v_uid) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'login_required');
  END IF;
  v_f := private._api_features(v_uid);
  IF coalesce((v_f->>'api.access')::boolean, false) IS NOT TRUE THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'not_entitled');
  END IF;
  IF p_days NOT IN (30, 90, 365) THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_days');
  END IF;
  v_max := coalesce((v_f->>'api.tokens.max')::int, 0);
  -- 串行化同一账号的并发创建，避免同时创建越过上限
  PERFORM pg_advisory_xact_lock(hashtext('api_tokens:' || v_uid));
  SELECT count(*) INTO v_active FROM private.api_tokens
   WHERE user_id = v_uid AND revoked_at IS NULL AND expires_at > now();
  IF v_active >= v_max THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'too_many_tokens', 'max', v_max);
  END IF;

  -- ulk_ + 64 位十六进制（两个 v4 UUID 拼接，约 244 位随机）
  v_token := 'ulk_' || replace(gen_random_uuid()::text, '-', '') || replace(gen_random_uuid()::text, '-', '');
  v_exp := now() + make_interval(days => p_days);
  INSERT INTO private.api_tokens (user_id, token_hash, token_prefix, label, expires_at)
  VALUES (v_uid, encode(sha256(convert_to(v_token, 'UTF8')), 'hex'), left(v_token, 12),
          left(coalesce(trim(p_label), ''), 40), v_exp)
  RETURNING id INTO v_id;

  -- 明文令牌只在这里出现这一次
  RETURN jsonb_build_object('ok', true, 'id', v_id, 'token', v_token, 'prefix', left(v_token, 12), 'expires_at', v_exp);
END;
$$;

CREATE OR REPLACE FUNCTION public.list_my_api_tokens()
RETURNS TABLE (id uuid, prefix text, label text, scopes text[], created_at timestamptz,
               expires_at timestamptz, last_used_at timestamptz)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private
AS $$
  SELECT t.id, t.token_prefix, t.label, t.scopes, t.created_at, t.expires_at, t.last_used_at
    FROM private.api_tokens t
   WHERE t.user_id = auth.uid() AND t.revoked_at IS NULL AND t.expires_at > now()
   ORDER BY t.created_at DESC;
$$;

CREATE OR REPLACE FUNCTION public.revoke_my_api_token(p_id uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE v_n integer;
BEGIN
  UPDATE private.api_tokens SET revoked_at = now()
   WHERE id = p_id AND user_id = auth.uid() AND revoked_at IS NULL;
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n > 0;
END;
$$;

REVOKE ALL ON FUNCTION public.create_my_api_token(text, integer) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.list_my_api_tokens() FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.revoke_my_api_token(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.create_my_api_token(text, integer) TO authenticated;
GRANT EXECUTE ON FUNCTION public.list_my_api_tokens() TO authenticated;
GRANT EXECUTE ON FUNCTION public.revoke_my_api_token(uuid) TO authenticated;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
