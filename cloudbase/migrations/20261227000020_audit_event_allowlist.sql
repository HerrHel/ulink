-- 审计上报改为动作白名单（2026-12-27）
--
-- 20261110000004 只校验 action 的字符，登录用户可以自己写入 admin_* 记录：
--   · detail 带 {"via":"online"} 写 30 条，admin_write 的每日上限即被占满，
--     封禁、解封、发码等线上写操作停用 24 小时；
--   · 伪造 admin_codes 且 count 不是数字，发码直接报错；
--   · 后台用户详情会显示伪造的记录。
-- 客户端只有三种登录事件，且从不带对象与 detail：其余动作一律拒绝，附带内容不入库。
-- 签名不变，旧前端照常可用。幂等。

BEGIN;

CREATE OR REPLACE FUNCTION public.audit_log_event(
  p_action      text,
  p_object_type text DEFAULT NULL,
  p_object_id   text DEFAULT NULL,
  p_detail      jsonb DEFAULT NULL
)
RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_uid text := auth.uid();
BEGIN
  IF v_uid IS NULL THEN
    RETURN false;  -- 未登录一律拒绝
  END IF;
  -- 新增客户端事件须在此登记；admin_ 前缀只属于后台
  IF p_action IS NULL OR p_action NOT IN ('login', 'login_password', 'password_reset') THEN
    RETURN false;
  END IF;
  -- 每分钟 10 次（防突发）、每日 200 次（UTC+8 自然日）
  IF public.consume_rate_limit('audit:uid:' || v_uid, 10, 60) IS NOT TRUE THEN
    RETURN false;
  END IF;
  IF public.consume_rate_limit(
    'audit:uid:' || v_uid || ':' || to_char(now() AT TIME ZONE 'Asia/Shanghai', 'YYYY-MM-DD'), 200, 90000
  ) IS NOT TRUE THEN
    RETURN false;
  END IF;

  INSERT INTO public.audit_log (uid, action, object_type, object_id, detail)
  VALUES (v_uid, p_action, '', '', NULL);
  RETURN true;
END;
$$;

REVOKE ALL ON FUNCTION public.audit_log_event(text, text, text, jsonb) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.audit_log_event(text, text, text, jsonb) TO authenticated, service_role;

SELECT pg_notify('pgrst', 'reload schema');

COMMIT;
