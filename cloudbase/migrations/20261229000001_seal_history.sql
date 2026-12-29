-- 把云端历史版本里没加密的账号 / 密码补上加密（2026-12-29）
-- 开启端到端加密前的历史快照里，账号是明文、密码只做了 base64，开启后一直留在库里。
-- 密钥只在用户设备上：前端列出这些版本、在本机加密后写回。历史表不开放 UPDATE，
-- 因此走这两个函数；写回只收密文，且只能改本人的行、只能改这两个字段。
BEGIN;

CREATE OR REPLACE FUNCTION private.is_sealed_text(p text)
RETURNS boolean LANGUAGE sql IMMUTABLE SET search_path = public, private
AS $$ SELECT p ~ '^[A-Za-z0-9+/=]{44}\.[A-Za-z0-9+/=]{16}\.[A-Za-z0-9+/=]{24,}$' $$;
REVOKE ALL ON FUNCTION private.is_sealed_text(text) FROM PUBLIC, anon, authenticated;

CREATE OR REPLACE FUNCTION public.my_plain_history(p_after bigint DEFAULT 0, p_limit integer DEFAULT 200)
RETURNS TABLE (id bigint, username text, password text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private
AS $$
  SELECT h.id, u.v, p.v
    FROM public.data_history h
    CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(h.data -> 'username') = 'string' AND h.data ->> 'username' <> ''
                                     AND NOT private.is_sealed_text(h.data ->> 'username') THEN h.data ->> 'username' END AS v) u
    CROSS JOIN LATERAL (SELECT CASE WHEN jsonb_typeof(h.data -> 'password') = 'string' AND h.data ->> 'password' <> ''
                                     AND NOT private.is_sealed_text(h.data ->> 'password') THEN h.data ->> 'password' END AS v) p
   WHERE h.user_id = auth.uid() AND h.item_type = 'bookmark' AND h.id > p_after
     AND (u.v IS NOT NULL OR p.v IS NOT NULL)
   ORDER BY h.id
   LIMIT least(greatest(p_limit, 1), 500)
$$;
REVOKE ALL ON FUNCTION public.my_plain_history(bigint, integer) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_plain_history(bigint, integer) TO authenticated, service_role;

-- p_items：[{ id, username?, password? }]，返回实际改了几行
CREATE OR REPLACE FUNCTION public.seal_my_history(p_items jsonb)
RETURNS integer LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private
AS $$
DECLARE v_uid text := auth.uid(); v_n integer;
BEGIN
  IF v_uid IS NULL OR jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) > 500 THEN RETURN 0; END IF;
  UPDATE public.data_history h
     SET data = h.data
       || CASE WHEN private.is_sealed_text(x.username) THEN jsonb_build_object('username', x.username) ELSE '{}'::jsonb END
       || CASE WHEN private.is_sealed_text(x.password) THEN jsonb_build_object('password', x.password) ELSE '{}'::jsonb END
    FROM jsonb_to_recordset(p_items) AS x(id bigint, username text, password text)
   WHERE h.id = x.id AND h.user_id = v_uid AND h.item_type = 'bookmark'
     AND (private.is_sealed_text(x.username) OR private.is_sealed_text(x.password));
  GET DIAGNOSTICS v_n = ROW_COUNT;
  RETURN v_n;
END;
$$;
REVOKE ALL ON FUNCTION public.seal_my_history(jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.seal_my_history(jsonb) TO authenticated, service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
