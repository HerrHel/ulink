-- 失效链接手动检查对所有人开放（2026-12-29）
--
-- 「检测死链」点一次查整个书签库，每个网站扣 1 次 linkcheck.daily；原先免费 3、PRO 50，
-- 一次都查不完，超出的全部显示「未确认」。改为各档每天 1000 个，只防滥用，不再作为档位差异。
-- PRO 的差异保留在每周自动检查（linkcheck.auto）与批量处理（前端按是否 PRO 放行）。
-- 全站日预算 CHECK_LINK_DAILY_BUDGET 仍兜底。

BEGIN;

UPDATE public.plans
   SET features = features || '{"linkcheck.daily": 1000}'::jsonb, updated_at = now()
 WHERE features ? 'linkcheck.daily'
   AND NOT (features @> '{"linkcheck.daily": 1000}'::jsonb);

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
