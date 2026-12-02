-- 数据库总账审计修复（2026-12-01，docs/DB_AUDIT_20261201.md F-07）：迁移链重建不出线上 plans
--
-- 迁移里只 INSERT 过 plus_monthly(1200) / plus_yearly(10800)；之后 plus_monthly 调价 1500、新增 pro_quarterly、
-- 测试档 test_1fen 都是在控制台手工完成的，迁移里只有对它们的 UPDATE（新环境里更新 0 行）。
-- 用迁移重建环境（灾备 / 新测试环境）会得到 ¥12 月付、没有季付档。
--
-- 本文件把全部档位写成真源，取值逐字对齐 2026-12-01 线上 plans（只读核对）：
--   - 线上执行：每行都与线上一致，WHERE ... IS DISTINCT FROM 不成立 → 0 行变更（不碰 updated_at）；
--   - 新环境：补齐缺失档位、把旧价改到现价。
-- 以后改价 / 改权益一律写迁移，不再在控制台手改（否则本文件与线上再次漂移，
-- cloudbase/tests/lifecycle.test.ts 的「迁移链可重建性」断言会提醒）。

BEGIN;

INSERT INTO public.plans AS p (id, name, price_cents, currency, period_days, active, features) VALUES
  ('free', '免费版', 0, 'CNY', NULL, true,
   '{"history.days": 7, "ai.trial.total": 30, "linkcheck.daily": 3, "video.deep.daily": 0, "video.extract.daily": 1}'),
  ('plus_monthly', 'PRO 月付', 1500, 'CNY', 30, true,
   '{"history.days": 365, "linkcheck.auto": 1, "linkcheck.daily": 50, "video.deep.daily": 2, "ai.requests.daily": 300, "ai.tokens.monthly": 3000000, "linkcheck.auto.max": 500, "ai.requests.monthly": 3000, "video.extract.daily": 10}'),
  ('pro_quarterly', 'PRO 季付', 3600, 'CNY', 90, true,
   '{"history.days": 365, "linkcheck.auto": 1, "linkcheck.daily": 50, "video.deep.daily": 2, "ai.requests.daily": 300, "ai.tokens.monthly": 3000000, "linkcheck.auto.max": 500, "ai.requests.monthly": 3000, "video.extract.daily": 10}'),
  ('plus_yearly', 'PRO 年付', 10800, 'CNY', 365, true,
   '{"history.days": 365, "linkcheck.auto": 1, "linkcheck.daily": 50, "video.deep.daily": 2, "ai.requests.daily": 300, "ai.tokens.monthly": 3000000, "linkcheck.auto.max": 500, "ai.requests.monthly": 3000, "video.extract.daily": 10}'),
  ('test_1fen', '测试档(1分)', 1, 'CNY', 1, false,
   '{"history.days": 90}')
ON CONFLICT (id) DO UPDATE SET
  name        = EXCLUDED.name,
  price_cents = EXCLUDED.price_cents,
  currency    = EXCLUDED.currency,
  period_days = EXCLUDED.period_days,
  active      = EXCLUDED.active,
  features    = EXCLUDED.features,
  updated_at  = now()
WHERE (p.name, p.price_cents, p.currency, p.period_days, p.active, p.features)
      IS DISTINCT FROM
      (EXCLUDED.name, EXCLUDED.price_cents, EXCLUDED.currency, EXCLUDED.period_days, EXCLUDED.active, EXCLUDED.features);

COMMIT;
