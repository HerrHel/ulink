-- PRO 的 AI 额度：3000 次/月、300 次/日、300 万 token → 1000 次/月、100 次/日、600 万 token（2026-12-26）
--
-- 依据见 docs/QUOTA_ENFORCEMENT.md：300 万 token 按典型对话只够几百次，
-- 远到不了 3000 次，页面承诺与实际不符。次数调低、token 翻倍，两个数字不再相差悬殊。
-- 只改已配置每月次数的付费档。

BEGIN;

UPDATE public.plans
   SET features = features || jsonb_build_object(
         'ai.requests.monthly', 1000, 'ai.requests.daily', 100, 'ai.tokens.monthly', 6000000)
 WHERE id <> 'free' AND features ? 'ai.requests.monthly';

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
