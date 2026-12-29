-- 日扣减与月扣减共享一次时区换算。退还仍优先使用原请求返回的月份。
-- 只替换现有定义中的取月语句，保留现场权限和其它业务逻辑，意外漂移时中止。
BEGIN;
DO $migration$
DECLARE
  spec record;
  src text;
BEGIN
  FOR spec IN SELECT * FROM (VALUES
    ('public.consume_daily_feature_quota(text,text,text)'::regprocedure,
     'v_month := public._quota_month(p_uid);',
     'v_month := left(v_day, 7);'),
    ('public.refund_daily_feature_quota(text,text,text,text)'::regprocedure,
     'v_month := coalesce(p_month, CASE WHEN p_day IS NOT NULL THEN left(p_day, 7) END, public._quota_month(p_uid));',
     'v_month := coalesce(p_month, left(v_day, 7));')
  ) AS t(fn, prev, replacement)
  LOOP
    src := pg_get_functiondef(spec.fn);
    IF strpos(src, spec.prev) > 0 THEN
      EXECUTE replace(src, spec.prev, spec.replacement);
    ELSIF strpos(src, spec.replacement) = 0 THEN
      RAISE EXCEPTION 'unexpected quota function definition %', spec.fn;
    END IF;
  END LOOP;
END;
$migration$;
COMMIT;
