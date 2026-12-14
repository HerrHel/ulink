-- PRO 套餐开通开放接口（API / MCP）权益
--
-- ⚠️ 执行顺序：必须在 kb-api 云函数部署并验证可用之后再执行本文件。
--   20261209000004～000006 先上线执行点（令牌、consume_api_access、只读 RPC），本文件才把权益写进套餐，
--   购买页对比表随之出现「开放接口」一组——「先有执行点再展示」（docs/QUOTA_ENFORCEMENT.md）。
--
-- 取值（docs/MCP_OPEN_API_DESIGN.md §4.1，产品决定 2026-12-09：免费档不开放 API）：
--   api.access          = 1     开通（数值 1 与 linkcheck.auto 同口径，购买页显示「包含」）
--   api.requests.daily  = 2000  每日调用次数（按账号时区 0 点刷新；MCP 的 initialize / tools/list 不计次）
--   api.tokens.max      = 5     同时有效的令牌数
-- 免费档不写这三个键：consume_api_access / create_my_api_token 对缺键一律视为未开通。
-- 只改三个 PRO 档位；test_1fen 测试档不动。重复执行无副作用（|| 合并同键覆盖）。

BEGIN;

UPDATE public.plans
   SET features = features || '{"api.access": 1, "api.requests.daily": 2000, "api.tokens.max": 5}'::jsonb,
       updated_at = now()
 WHERE id IN ('plus_monthly', 'pro_quarterly', 'plus_yearly')
   AND NOT (features @> '{"api.access": 1, "api.requests.daily": 2000, "api.tokens.max": 5}'::jsonb);

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
