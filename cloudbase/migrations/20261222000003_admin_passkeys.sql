-- 线上管理后台的通行密钥（指纹 / 面容）。只存公钥；私钥与生物信息从不离开手机。
--
-- epoch 由云函数从 ADMIN_SESSION_SECRET 派生：更换密钥（setup-online.mjs --reset）后旧通行密钥自动失效。

BEGIN;

CREATE TABLE IF NOT EXISTS private.admin_passkeys (
  id           text PRIMARY KEY,           -- WebAuthn 凭证 ID（base64url）
  epoch        text NOT NULL,
  public_key   text NOT NULL,              -- SPKI（base64url）
  name         text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  last_used_at timestamptz
);
ALTER TABLE private.admin_passkeys ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.admin_passkeys FROM PUBLIC, anon, authenticated;

-- p_op：list 列出 / find 取公钥 / used 记使用时间 / add 绑定 / remove 解绑。add、remove 与审计同一事务
CREATE OR REPLACE FUNCTION public.admin_passkey(p_op text, p_epoch text, p_args jsonb DEFAULT '{}'::jsonb)
RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_id   text := p_args->>'id';
  v_name text;
BEGIN
  IF length(coalesce(p_epoch, '')) < 16 THEN RAISE EXCEPTION 'admin_passkey_bad_epoch'; END IF;

  IF p_op = 'list' THEN
    RETURN (SELECT coalesce(jsonb_agg(t), '[]'::jsonb) FROM (
      SELECT id, name, created_at, last_used_at FROM private.admin_passkeys
       WHERE epoch = p_epoch ORDER BY created_at DESC) t);

  ELSIF p_op = 'find' THEN
    RETURN (SELECT to_jsonb(public_key) FROM private.admin_passkeys WHERE id = v_id AND epoch = p_epoch);

  ELSIF p_op = 'used' THEN
    UPDATE private.admin_passkeys SET last_used_at = now() WHERE id = v_id AND epoch = p_epoch;
    RETURN to_jsonb(FOUND);

  ELSIF p_op = 'add' THEN
    PERFORM pg_advisory_xact_lock(hashtext('admin-passkey'));
    DELETE FROM private.admin_passkeys WHERE epoch <> p_epoch;
    IF (SELECT count(*) FROM private.admin_passkeys) >= 5 THEN RETURN to_jsonb(false); END IF;
    INSERT INTO private.admin_passkeys (id, epoch, public_key, name)
    VALUES (v_id, p_epoch, p_args->>'key', p_args->>'name');
    PERFORM fn_audit_write('admin_passkey_add', p_args->>'actor', 'admin', NULL, NULL, jsonb_build_object('note', p_args->>'name'));
    RETURN to_jsonb(true);

  ELSIF p_op = 'remove' THEN
    DELETE FROM private.admin_passkeys WHERE id = v_id AND epoch = p_epoch RETURNING name INTO v_name;
    IF v_name IS NULL THEN RETURN to_jsonb(false); END IF;
    PERFORM fn_audit_write('admin_passkey_remove', p_args->>'actor', 'admin', NULL, NULL, jsonb_build_object('note', v_name));
    RETURN to_jsonb(true);
  END IF;

  RAISE EXCEPTION 'admin_passkey_unknown_op';
END;
$$;

REVOKE ALL ON FUNCTION public.admin_passkey(text, text, jsonb) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_passkey(text, text, jsonb) TO service_role;

COMMIT;
