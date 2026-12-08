# 额度强制执行现状（Quota Enforcement）

> 2026-10-31 更新。目标：**对外展示的每个额度都有服务端可拒绝的执行点**；没有执行点的就从展示中撤下。
> 结论：`plans.features` 的 10 个键中，**7 个已有服务端强制点**，2 个撤下（sync.devices、storage.bytes），
> `history.days` 已落地为按 plan 的历史保留期清理。
>
> 2026-11-21：`history.days` 改为 **免费 7 天 / PRO 365 天**（原两档同为 90 天，无差异）；`storage.bytes` 从未有执行点，
> 从所有套餐撤下（迁移 `20261121000001_history_days_tiering.sql`）。
>
> 2026-11-21（二）：**AI 改为 PRO 专属**，免费档改为 `ai.trial.total = 30` 终身试用（预填 / 补齐 / 对话共用、不重置），
> 撤下免费档的 `ai.requests.daily` / `ai.tokens.monthly`。执行点：`consume_ai_access`（`mimo-chat` 与 `ai-api` 共用，
> 计数表 `ai_trial_usage`，失败经 `refund_ai_trial` 退还）；`ai-api` 预填此前**完全不看套餐**，本次补上。
> 读取网页公开标题 / 图标 / 描述不属于 AI，不计次。迁移 `20261121000002_ai_trial_lifetime.sql`。

> 2026-11-24：PRO `ai.tokens.monthly` **20 万 → 300 万**（迁移 `20261124000001_pro_ai_tokens_monthly.sql`）。
> 原 20 万比「每日 100 次」更早触顶（一次对话按输入全文 + 输出字节折算就要几千 token），重度用户月中被卡；
> 现以每日 100 次为对用户展示的主限制，月度 token 只作防滥用兜底（用满 ≈ ¥3.6/月 < 年付折合 ¥9/月）。
> 同步修正 mimo-chat 月额度耗尽提示：只有 PRO 会走到该分支，不再引导「升级 PRO」，改为「下月 1 日自动恢复」。

> 2026-11-27：**PRO AI 改为每月 3000 次为主限额**（`ai.requests.monthly`），`ai.requests.daily` 改为 300 次/日的防滥用
> 上限（平时不展示，接近才提醒），`ai.tokens.monthly` 仍作成本兜底。原「每日 100 次」理论月上限约 3000 次，
> 改为每月 3000 次不缩水存量订阅权益且可随用随取。执行点不变：仍是 `consume_daily_feature_quota(uid, 'ai.requests.daily')`，
> 其内部在单日放行后再扣月度键 `feature:ai.requests.monthly:<uid>:<账号时区年月>`，月度不足时退还单日次数并返回
> `scope:'monthly'`（mimo-chat 提示「本月 AI 次数已用完」、ai-api 返回 `monthly_exhausted`）；`refund_daily_feature_quota`
> 对 `ai.requests.daily` 同步退还月度。云函数只改了提示文案，不部署也能正确拦截（只是文案仍说「今日」）。
>
> 同日：**每日额度按账号时区 0 点刷新**（迁移 `20261127000002_quota_timezone.sql` → `…000003_quota_monthly.sql` →
> `…000004_my_ai_access_usage.sql`，因 `tcb db execute` 单批 ≤10KB 拆为 3 批，须按序执行；PRO 月度次数在第 2 批启用）。账号绑定 IANA 时区
> （`public.user_quota_tz`，首次登录由浏览器 `Intl` 时区自动上报，`set_my_timezone(p_tz, p_initial)`）；
> `consume_daily_feature_quota` / `refund_daily_feature_quota` 的日期键改由 `_quota_today(uid)` 计算（两者必须同口径）。
> 防钻空子：改时区只登记 pending，到**当前时区下一个 0 点**才生效（当天用量照算）；手动修改 30 天一次；首次上报若当天
> 已有用量同样延后生效。未登记账号沿用 Asia/Shanghai。**不在范围**（仍按北京时间，界面不展示）：extract-video uid 日配额、
> check-link 自动巡检上限（JS 拼日期键）。~~月度 token（`usage_ledger.period` 由 mimo-chat 按北京年月写入）~~ →
> **2026-12-08 已对齐**：`reserve_quota` 收到 `p_period = NULL` 时由库按 `_quota_month(uid)` 定账期并回传，`settle_quota`
> 冲正一律记到预扣行的账期，`my_ai_access` / `ai_quota_check` 读同一账期；token 与次数共用一个「每月重置」时刻
>（迁移 `20261208000001`～`000002`，见 `docs/HTTP_ENTRY_AUDIT_20261208.md`）。同批：每日 / 每月额度**扣在哪天就退回哪天**
>（`consume_daily_feature_quota` 回传 `day` / `month`，`refund_daily_feature_quota` 接受 `p_day` / `p_month`，`000003`）。
>
> 同日：**额度对用户可见**。`my_ai_access` 返回额度时区状态与 `daily_resets_at`；对 PRO 还返回 `daily_used / daily_limit`
> （`ai.requests.daily`，读当日键，取 `least(count, limit)`）与 `monthly_used_tokens / monthly_limit_tokens /
> monthly_resets_at`（同 `ai_quota_check` 口径），只读不改计数。前端
> `useEntitlement.aiQuotaView` 统一展示：AI 助手输入框下 `AiQuotaChip`（免费常驻剩余次数；PRO 仅今日剩余 ≤10 或
> 本月 ≥80% 时出现）+ 设置「会员与权益」的「AI 试用 / 今日 AI 次数 / 额度刷新时区」行（恢复时刻经
> `lib/quotaTime.ts` 换算为用户本地时间）；每次 AI 对话 / 整理后 `refreshAiAccessSoon` 以服务端为准刷新。

> 2026-11-29：**智能预填不再悄悄消耗免费试用**。新建书签的自动预填只有 PRO 调 AI；免费 / 未登录 / 额度未知时请求体带
> `noAi: true`，`ai-api` 经 `extractSkipsAi` 跳过 `checkAiAccess`（不查不扣，只读网页原标题 / 描述，aiGate 为 null）。
> AI 提炼改为用户点弹窗里的「AI 补全 · 剩 N 次」才发生。同一网址本会话内 AI 结果缓存复用（`useBookmark` `_aiResultCache`，50 条），
> 重复触发不再扣次；用了 AI 后 `refreshAiAccessSoon` 以服务端为准刷新各处剩余次数。

> ⚠️ **2026-12-01 发现：日 / 月额度在线上约每 10 分钟被清零**（自 2026-10-22 起）。`consume_rate_limit` 的 5% 概率清理按**调用方**窗口删**全表**（`20261022000037`），60 秒窗口的分钟限流一命中就删掉所有超过 10 分钟的计数行。受影响：`linkcheck.daily`、`video.extract.daily`、PRO AI 日次数与月 token、匿名日额度、下单频率限制、匿名通行证额度。**不受影响**：AI 终身试用（`public.ai_trial_usage` 单独计）。修复迁移 `20261201000001_rate_limit_per_row_window.sql`（每行记录自身窗口，只删超过两倍自身窗口的行），回归守卫 `src/__tests__/infra/rate-limit-cleanup.test.ts`。下文「已强制」的各项，在修复迁移执行前实际只在约 10 分钟窗口内生效。

## 一、总览

| 额度键 | 是否强制 | 强制点 | 备注 |
|---|---|---|---|
| `ai.tokens.monthly` | ✅ | `mimo-chat` → `ai_quota_check`（`BILLING_MODE=enforce`） | 月度 token 总量 |
| `ai.requests.daily` | ✅ **2026-10-31 补** | `mimo-chat` / `ai-api`（2026-11-21 起）→ `consume_daily_feature_quota` | 仅 PRO：100/日（免费档已撤下，改用 `ai.trial.total`） |
| `ai.trial.total` | ✅ **2026-11-21** | `consume_ai_access`（`mimo-chat`、`ai-api` 的 extract / candidates）→ `ai_trial_usage` 原子 +1 | 仅免费档：累计 30 次不重置；上游失败退还；必须登录 |
| `video.extract.daily` | ✅ | `extract-video`（`consume_rate_limit`） | 轻量解析 |
| `video.deep.daily` | ✅ | `extract-video` deep 提交 / 状态查询（失败退额度） | 2026-10-31 正式生效 |
| `linkcheck.daily` | ✅ **2026-10-31 补** | `check-link` → 可选鉴权（`cb-auth`）+ `resolve_entitlement` + `consume_rate_limit('link-check:uid:{uid}:{date}')` | 只计**手动**检查（`mode=manual`）；自动巡检按 `linkcheck.auto.max` 另行限制 |
| `linkcheck.auto` / `linkcheck.auto.max` | ✅ | 客户端按权益开关自动巡检；单次巡检条数上限 | 与 `linkcheck.daily` 分离，避免巡检打满每日额度 |
| `history.days` | ✅ **2026-10-31 补** | `cleanup_expired_data` 按用户 plan 的 `history.days` 清理 `data_history` | 由 `maintenance` 日跑；free 7 天 / PRO 365 天（2026-11-21）；仅指云端历史，本机 `lv_hist:*` 按条数保留、不受套餐影响 |
| `storage.bytes` | ❌ **已撤下（2026-11-21）** | 无（图片直传对象存储，未做容量统计/拦截） | 从未执行，按「先有执行点再展示」从 plans 移除；实现图片配额需改上传链路，见下 |
| `sync.devices` | ❌ **已撤下** | — | 无设备体系，无法执行；2026-10-31 从 `plans.features` 移除 |
| `test_1fen` 测试档 | — | — | 仅测试用，未配置额度 |

## 二、实现说明

### 1) `ai.requests.daily`
- `mimo-chat` 在 token 月度额度检查之后、调用上游之前执行：调用 `consume_daily_feature_quota(uid, 'ai.requests.daily', 'ai:req:')`；该 SQL 函数内部解析权益（**过期/退款自动回落 free 档**）、按 UTC+8 自然日消费 `consume_rate_limit`，返回 `{ok, limited, limit}`；超额 429 `quota_exceeded`（`quota: ai.requests.daily`）。
- RPC 失败 **fail-open**（与 token 额度一致，配额系统故障不误伤用户），日志留痕。
- 免费档此前无该键 → 等于免费用户无每日请求上限；迁移已补 20/日。

### 2) `linkcheck.daily`
- `check-link` v1 原本没有用户身份（只按 IP 哈希限流）；本次增加**可选鉴权**：请求带 `Authorization: Bearer <token>` 时用 `cb-auth` 换 uid，按用户 plan 执行每日额度；**匿名请求不要求 token**，仍走 IP 分钟限流（本地/未登录用户不受影响）。
- 额度消费同样走 `consume_daily_feature_quota(uid, 'linkcheck.daily', 'link-check:uid:')`，与 AI 日请求共用「过期回落 free」逻辑。
- 前端 `invokeCbFunction` 增加可选 token 参数，死链检测会附带登录 token；`mode=manual|auto` 区分手动与自动巡检。
- 口径：手动检查计 `linkcheck.daily`；自动巡检按 `linkcheck.auto.max`（单次上限）+ 分钟限流，避免一次 500 条巡检打满 PRO 的 50 次/日。
- 已知边界：`mode` 由客户端上报，属于**防误用/成本控制**而非对抗性强制；对抗性滥用仍依赖 IP 分钟限流与后续风控。

### 3) `history.days`
- `cleanup_expired_data` 新增第 ③ 步：按每个用户的 plan 保留期删除 `data_history` 早期版本（`resolve_entitlement → features['history.days']`，缺省 90 天）。
- 无需改 `maintenance` 代码：它已调用该 RPC，下一次定时执行即生效（迁移后已手工调用验证返回 `history_deleted`）。

### 4) `storage.bytes`
- 现状：笔记图片由前端直传对象存储，服务端没有容量统计/拦截；做真实配额需要改上传链路（服务端签发/校验 + 增量统计），成本较高。
- 处理：~~购买页标注「展示值，暂未限额」~~ → 2026-11-21 起从 `plans.features` 撤下，不再展示；真正实现配额后再加回。后续实现见 `docs/TECH_DEBT.md` 待办。

### 5) `sync.devices`
- 同步没有设备注册表，无法执行；按产品决定撤下，不再展示（迁移同时从 `plans.features` 删除）。

## 三、剩余建议

1. `storage.bytes` 图片配额（P2）：上传前按用户汇总已用容量并拒绝超额；需要改 `imageStorage`/上传云函数。
2. `linkcheck.daily` 的 `mode` 若要做强对抗，需要服务端区分「手动触发」的可靠信号（例如专用接口/一次性令牌），当前仅防误用。
3. 任何新增额度键：先有服务端执行点，再加入 `plans.features` 与购买页，否则视为虚假承诺。
