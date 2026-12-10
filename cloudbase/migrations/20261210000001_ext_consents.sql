-- 浏览器扩展 2.1「保存网站密码」：单独同意记录（PIPL 第 29 条，网站登录信息属敏感个人信息）
--
-- 设计：docs/EXTENSION_ROADMAP.md「2.1」。扩展外壳先弹单独同意并申请可选权限，用户同意后由侧边栏里的
-- 与链（已登录、已开端到端加密）调用 record_my_ext_consent 记一笔；关闭功能时再记一笔撤回。
--
-- 只追加、不修改：每次同意 / 撤回都是一行，需要时能出示完整的同意历史（何时、按哪一版政策、哪一版扩展）。
-- 表放在 private schema，API 角色不可直接读写，只能经下面两个「只认 auth.uid()」的函数。
-- 注销账号时一并删除（20261210000002 更新 purge_user_data）。
--
-- 不存任何网站账号、密码或网址：网站密码按书签字段端到端加密存储，与本表无关。

BEGIN;

CREATE TABLE IF NOT EXISTS private.ext_consents (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id        text NOT NULL,
  kind           text NOT NULL CHECK (kind IN ('site_credentials')),
  granted        boolean NOT NULL,
  policy_version text NOT NULL,
  ext_version    text NOT NULL DEFAULT '',
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_ext_consents_user_kind ON private.ext_consents (user_id, kind, created_at DESC);

-- 记录一次同意 / 撤回。kind 白名单；版本号只收短的字母数字串（防灌入任意内容）；每账号每天最多 50 笔。
CREATE OR REPLACE FUNCTION public.record_my_ext_consent(
  p_kind text, p_granted boolean, p_policy_version text, p_ext_version text DEFAULT ''
)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE
  v_uid text := auth.uid();
  v_n integer;
  v_at timestamptz;
BEGIN
  IF v_uid IS NULL OR length(v_uid) = 0 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'login_required');
  END IF;
  IF p_kind IS NULL OR p_kind NOT IN ('site_credentials') OR p_granted IS NULL THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_args');
  END IF;
  IF p_policy_version IS NULL OR p_policy_version !~ '^[0-9A-Za-z._-]{1,32}$'
     OR coalesce(p_ext_version, '') !~ '^[0-9A-Za-z._-]{0,32}$' THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'invalid_args');
  END IF;
  -- 串行化同一账号的并发写入，计数才准
  PERFORM pg_advisory_xact_lock(hashtext('ext_consents:' || v_uid));
  SELECT count(*) INTO v_n FROM private.ext_consents
   WHERE user_id = v_uid AND created_at > now() - interval '1 day';
  IF v_n >= 50 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'rate_limited');
  END IF;
  INSERT INTO private.ext_consents (user_id, kind, granted, policy_version, ext_version)
  VALUES (v_uid, p_kind, p_granted, p_policy_version, coalesce(p_ext_version, ''))
  RETURNING created_at INTO v_at;
  RETURN jsonb_build_object('ok', true, 'granted', p_granted, 'at', v_at);
END;
$$;

-- 本人当前状态：最近一笔；从未记录过视为未同意
CREATE OR REPLACE FUNCTION public.get_my_ext_consent(p_kind text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private
AS $$
  SELECT coalesce(
    (SELECT jsonb_build_object('granted', c.granted, 'policy_version', c.policy_version,
                               'ext_version', c.ext_version, 'at', c.created_at)
       FROM private.ext_consents c
      WHERE c.user_id = auth.uid() AND c.kind = p_kind
      ORDER BY c.created_at DESC, c.id DESC
      LIMIT 1),
    jsonb_build_object('granted', false)
  );
$$;

REVOKE ALL ON FUNCTION public.record_my_ext_consent(text, boolean, text, text) FROM PUBLIC, anon;
REVOKE ALL ON FUNCTION public.get_my_ext_consent(text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.record_my_ext_consent(text, boolean, text, text) TO authenticated;
GRANT EXECUTE ON FUNCTION public.get_my_ext_consent(text) TO authenticated;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
