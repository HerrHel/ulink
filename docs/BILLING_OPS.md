# 计费与合规运维手册（Billing Ops）

> 配套文档：`BILLING_DESIGN.md`（设计）、`SHARE_PASSWORD.md`（分享密码）、`legal/`（法律文本）
> **当前状态（2026-11-10 更新）**：计费已部署上线——迁移已应用、`pay` 云函数与 `/pay` 网关路由已上线（微信 Native 已配置收款；支付宝电脑/手机网站支付代码就绪并支持自适应收银台）、`redeem`/`account` 已在 13 个 HTTP 函数之列；**2026-11-07 经 `tcb fn detail mimo-chat -e ulink-d1g5srvjo54b1886a --json` 实测线上 `mimo-chat` 的 `BILLING_MODE=enforce`**，`reserve_quota → 调用 → settle_quota` **两段式计费已接入** `mimo-chat`（客户端断连亦会 settle）。成本口径与收费点选择于 2026-10-31 核实、2026-11-07 经线上实测复核，PRO 套餐月付为 ¥15。
>
> 本文 §7「回滚到 shadow」操作仍然有效；但 §3 表里「暂勿开启」、§4 的阶段划分、§5 的「支付尚未做」均为上线前口径，属**历史记录（已过时）**，勿据此判断当前状态。

---

## 1. 组成一览

| 组件 | 位置 | 作用 |
|---|---|---|
| 迁移 A | `cloudbase/migrations/20261025000002_billing_core.sql` | plans / entitlements / orders / usage_ledger + resolve_entitlement / reserve_quota / settle_quota / record_usage |
| 迁移 B | `cloudbase/migrations/20261025000003_data_retention_cleanup.sql` | cleanup_expired_data / purge_user_data / list_user_image_paths |
| 迁移 C | `cloudbase/migrations/20261025000001_share_password.sql` | share_password_hash + get_share_secret / set_share_password |
| 云函数 | `cloudbase/functions/mimo-chat/` | 已是按 uid 限流 + **`BILLING_MODE=enforce` 两段式计费（reserve_quota → 调用 → settle_quota）** |
| 云函数 | `cloudbase/functions/account/` | 账号注销（删数据 + 删图片） |
| 云函数 | `cloudbase/functions/maintenance/` | 定时清理错误日志（可清回收站） |
| 云函数 | `cloudbase/functions/share-admin/` | 设置/清除分享访问密码 |
| 云函数 | `cloudbase/functions/share-ssr/` | 访问密码门（已改造） |

## 2. 部署顺序（重要：迁移必须先于云函数）

```bash
# ① 迁移（按文件名顺序执行；每条都是幂等的）
# ⚠️ `tcb db execute` 只有 --sql、没有 --file（CLI 3.8.7 实测），多行 SQL 用仓库脚本传参：
node scripts/apply-cloudbase-migration.mjs cloudbase/migrations/20261025000001_share_password.sql
node scripts/apply-cloudbase-migration.mjs cloudbase/migrations/20261025000002_billing_core.sql
node scripts/apply-cloudbase-migration.mjs cloudbase/migrations/20261025000003_data_retention_cleanup.sql
# 后续迁移同理按文件名顺序执行（redeem / payment_flow / free_tier_hooks / linkcheck_scan_limit /
# video_deep_quota / deep_quota_refund / ai_quota_expiry…）；单文件 >10KB 时需先分批。

# ② 派生资产（share-render / share-lock / cb-auth）
node scripts/build-fn-assets.mjs

# ③ 云函数
node scripts/deploy-cloudbase-fn.mjs mimo-chat
node scripts/deploy-cloudbase-fn.mjs share-ssr
node scripts/deploy-cloudbase-fn.mjs share-admin
node scripts/deploy-cloudbase-fn.mjs account
```

`maintenance` 是**事件型**定时任务函数（每日 03:00 备份 + 清理；每 10 分钟自动对账，见 §6.5），已纳入统一部署脚本支持：

```bash
# 部署 maintenance 并自动确保两个定时触发器：daily-maintenance（0 0 3 * * * *）、billing-reconcile（0 */10 * * * * *）
node scripts/deploy-cloudbase-fn.mjs maintenance
```

> 手动部署说明（历史参考）：原先通过手写临时 `cloudbaserc.json` + `tcb fn trigger create`，现由 `scripts/deploy-cloudbase-fn.mjs` 全自动幂等处理，防触发器丢失。

> 校验：`bash <tcb> fn detail maintenance -e <envId>` 的 `Triggers` 行应显示
> `daily-cleanup：{"cron":"0 0 3 * * * *"}`。
> ⚠️ Windows Git Bash 下 `tcb` 需 `MSYS_NO_PATHCONV=1`，否则参数里的路径/表达式会被改写。

## 3. 环境变量

| 变量 | 函数 | 默认 | 说明 |
|---|---|---|---|
| `SHARE_LOCK_SECRET` | share-ssr | 无 | 票据签名密钥（≥32 字节随机）。**缺失时带密码的分享直接 503** |
| `SHARE_SSR_IP_HASH_SALT` | share-ssr | `ulink-share-ssr` | 密码尝试限流 IP 盐 |
| `SHARE_ADMIN_IP_HASH_SALT` | share-admin | `ulink-share-admin` | 同上 |
| `IP_HASH_SALT` | account | 无 | 预留 |
| `ALLOWED_ORIGINS` | share-admin / account | 无 | **必须**含站点源，否则 CORS 拒绝 |
| `BILLING_MODE` | mimo-chat | `shadow`（代码默认） | `shadow`=只记录；`enforce`=按额度拦截。**线上现为 `enforce`**（2026-11-07 经 `tcb fn detail` 实测）；如需回退改回 `shadow`，见 §7 |
| `ERROR_LOG_KEEP_DAYS` | maintenance | `365` | 错误日志保留天数（对应「最长 12 个月」承诺） |
| `TRASH_KEEP_DAYS` | maintenance | `0` | 回收站自动清理；0=关闭（与政策「不设自动过期」一致） |

生成密钥：

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

## 4. 影子计量 → 正式收费（阶段划分已完成）

> **状态说明（2026-11-07）**：本节以下「阶段 1 → 阶段 3」是**上线前的推演与决策记录，现已完成，属于历史记录（已过时）**。线上现状：`BILLING_MODE=enforce`（2026-11-07 经 `tcb fn detail` 实测）、`reserve_quota → 调用 → settle_quota` 两段式计费已接入 `mimo-chat`、`pay` 云函数已上线。成本测算、收费点选择、校准条件等**历史决策依据保留如下**，仅供日后复盘，不再作为待办执行。

### 阶段 1：影子计量（历史记录，已过时）

- （当时）`BILLING_MODE=shadow`：只往 `usage_ledger` 写 `ai.requests` / `ai.chars`，**不拦截任何请求**
- 用户体验完全不变；目标是拿到真实用量分布

### 阶段 2：额度怎么定（多数情况下**不需要**等数据）

#### 先看真实成本

MiMo-V2.6-Flash 国内价（元 / 百万 tokens）：

| | 缓存命中 | 未命中 | 输出 |
|---|---|---|---|
| 输入 | 0.02 | 1.00 | — |
| 输出 | — | — | 2.00 |

按常见拆分（输入 80%、输出 20%）测算单用户月成本：

| 额度 | 满额成本 | 备注 |
|---|---|---|
| 20,000 token/月（当前 free） | **¥0.02** | 基本等于免费 |
| 200,000 token/月（当前 plus） | **¥0.24** | 单用户月成本不到 3 毛 |
| 2,000,000 token/月 | ¥2.4 | 重度用户 |

#### 结论：token 成本低到不需要用统计数据校准

关键认知：**额度是上限，不是承诺的消耗**。用户没用满，你一分钱不花。

- 额度调高 → 成本**不会**涨（除非有人用满），只是"撞墙"变少
- 额度调低 → 成本也**不会**涨（封顶了），只是更容易让人撞墙
- 真正的成本风险只有一个：**少数人用满上限**

所以额度应按「我能承受的 × 预期薅羊毛人数」倒推，而不是按"典型用户用量"。当前 free 的 20,000 token 完全够用（成本 ¥0.02），**不必等任何数据**。

#### 那什么时候才真的需要校准数据？

当收费点选错的时候。成本结构如下：

| 收费点 | 有无真实成本 | 是否需要数据校准 |
|---|---|---|
| AI token 额度 | 几乎没有（¥0.02~0.24/月） | ❌ 不需要 |
| 对象存储 | 有（5GB ≈ ¥0.5/月） | ❌ 成本可预测 |
| 死链检测 `linkcheck` | 有（每次外呼） | ✅ 需要（频次差异极大） |
| 视频/网页解析 `video.extract` | 有（每次外呼） | ✅ 需要 |
| 视频深度解析 `video.deep`（ASR + OCR） | 有（下载音视频 + 语音识别/OCR 算力，比轻量解析高 2~3 个数量级） | ✅ 必须独立计量、独立额度；**2026-10-31 起定位为实验性实验室功能（需浏览器扩展，B站正式/抖音小红书实验性），不进入主套餐卖点** |

**这才是关键**：收费点要放在**有真实外部成本**的项上。把「AI token 额度」当卖点会出现「收 ¥12 却只花了 ¥0.24」的观感问题——用户会觉得自己被宰了。

当前套餐设计已经符合这个逻辑：`free` 含少量 `linkcheck`（3 次/日）与 `video.extract`（1 次/日）作为转化钩子，`plus` 为 50 次/天、10 次/天；`video.deep` 只给登录/付费用户（PRO 2 次/日，free 0），且**仅作为实验性体验额度**（需扩展、不保证平台覆盖），不作为主套餐固定承诺。**保持这个结构**，且深度解析必须独立额度——它单次成本远高于轻量解析。

#### 将来真要用数据校准时，注意小样本的偏差来源

1. 早期用户是「最主动的一批」→ P95 偏高，这是**保守方向**（安全）
2. 你自己是作者兼重度用户（会为了测试用满所有功能）→ **你的 P95 ≈ 未来重度用户的 P95**，是有价值的样本，不是噪声
3. 真正需要担心的不是「用户少」，而是「用户结构还没稳定」（来的都是技术圈尝鲜者）

所以启动期的正确做法：**先用成本倒推设一个宽裕值，等有 20+ 真实用户、且发现分布跨度过大时再调**。调额度只需：

```sql
UPDATE public.plans SET features = features || '{"linkcheck.daily": 30}'::jsonb WHERE id = 'plus_monthly';
```

无需改代码、无需发版。

> 补充（历史记录）：影子计量阶段记的是 `ai.chars`（字符数），token 是估算值（中文约 1~1.5 字符/token，英文约 4 字符/token，混合保守取 2）。若将来需要精确 token，可在请求里加 `stream_options: { include_usage: true }` 并从 SSE 尾部解析 `usage` —— 但由于成本本就极低，暂不值得动核心流式转发逻辑。

### 阶段 3：开启额度拦截（enforce，已完成）

1. ~~先把 `reserve_quota` / `settle_quota` 在 mimo-chat 中接上~~ —— **已接入**：AI 请求现为 `reserve_quota → 调用 → settle_quota` 两段式，客户端断连亦会 settle；
2. ~~`BILLING_MODE=enforce` 灰度放量~~ —— **已上线**：线上 `mimo-chat` 现为 `enforce`（2026-11-07 经 `tcb fn detail` 实测）；
3. 持续观察 `quota_exceeded` 计数与用户反馈（常态运维，见 §8）。

> ⚠️ 历史约束（上线前置条件，现已满足）：AI 请求须改成 `reserve → 调用 → settle` 两段式（客户端断连也要 settle），
> 否则用户「发起后立刻断开」即可白嫖 token。详见 `BILLING_DESIGN.md` §4。

## 5. 支付接入（已上线）

> **当前状态（2026-11-07）**：`pay` 云函数与 `/pay` 网关路由已上线，**微信 Native 已配置、可收款**；支付宝密钥已配置（2026-12-26 实查），尚无真实付款记录。以下为接入时的设计要点与决策依据，保留备查，不再是「尚未做」的待办。

个体户营业执照已具备，可开微信支付/支付宝商户号。接入时：

1. `orders` 表已就绪，`channel` 允许 `wechat`/`alipay`；
2. 回调必须验签，且用 `idempotency_key` 唯一约束防重复发货（渠道会重发，微信最多 8 次）；
3. 回调成功后写 `entitlements`（`plan_id` / `expires_at` / `source='order'`），**不要**依赖「取消订阅」回调来降级——按 `expires_at` 算，过期即失效；
4. 金额一律整数分，`amount_cents`。

## 6. 日常运维

### 本机管理页（2026-12-22，首选）

```bash
npm run admin             # 连线上数据库，自动打开浏览器；Ctrl+C 关闭
npm run admin -- --demo   # 本地临时库 + 假数据，练手用，不联网
```

- 功能与手机后台对齐：用户诊断（异常提醒、登录设备、操作时间线）、兑换码创建与作废（2026-12-27 补上）；手机后台加了页面或操作而本机没有，`cloudbase/tests/admin-console.test.ts` 会失败。
- 电脑三栏布局：左侧导航、中间列表、右侧用户详情（不挡列表）。快捷键：`1`～`7` 换页，`/` 搜用户，`↑` `↓` 换用户，`Esc` 关详情，`R` 刷新；每 30 秒自动刷新，填写或选中文字时不刷。配色、圆角、字体直接读主站的 `src/styles/tokens.css` 与 `public/fonts`，主站改了自动跟着变；右上角可切换深浅色，默认跟随系统。
- Windows 可直接双击 `scripts/admin/open-admin.cmd`（自动挑空闲端口并打开浏览器，关掉窗口即停止）。
- 只监听 `127.0.0.1`、不部署；代码在 `scripts/admin/`，契约测试 `cloudbase/tests/admin-console.test.ts`。
- 直连腾讯云 API，密钥取 `~/.config/.cloudbase/auth.json` 或环境变量 `TENCENTCLOUD_SECRETID` / `TENCENTCLOUD_SECRETKEY`；不依赖 `tcb` 登录状态。
- 重置 AI 试用（仅本机后台）：用户详情里「重置试用」，把已用次数清零，上限不变（老账号仍是 30 次）；没用过的不显示按钮。
- 延长会员 / 封禁 / 解封 / 登记退款 / 重置试用都要填原因，与 `audit_log`（`admin_*`）同一事务提交，按操作编号去重，断网重试不会重复生效。
- 用户端找回未付完的订单（2026-12-26）：下单时本机记订单号 `lv_pay_pending`（随账号走，不存二维码），刷新、重新登录或再开收银台时先查单，
  已付款就刷新会员并提示，还能付就给「继续支付」，不重新下单（`composables/domain/pendingOrder.ts`）。`orders.expires_at` 是付款截止时间，账单里不能当会员有效期显示。
- 登记退款不会打款，仍需先在商户后台退款（见 §6.5）。**2026-12-27 起本机管理页支持「一键原路退款」**：已支付的微信/支付宝订单旁有该按钮，点它直接调渠道退款接口、成功后自动完成登记与会员天数扣减（`scripts/admin/channel-refund.mjs`，密钥取 `.env.local` 的 `WXPAY_*` / `ALIPAY_*`，演示模式不显示）。2026-12-29 起手机在线后台也有「原路退款」，经 `pay` 云函数执行，有每日上限，见 `docs/ADMIN_CONSOLE.md`「原路退款」。封禁后不能使用 AI、购买或兑换会员、新开分享（2026-12-26 起 AI 与兑换也拦），也不能用开放 API 和网页正文读取（2026-12-29 起）；不拦登录，也不会关闭已公开的分享。
- 下面的 SQL 供管理页不可用时手工执行。

### 每日

```sql
-- 昨日用量与活跃
SELECT metric, count(*), sum(amount)
FROM public.usage_ledger
WHERE created_at >= now() - interval '1 day'
GROUP BY metric;

-- 未结算的预留（客户端断连导致的悬挂）
SELECT count(*) FROM public.usage_ledger
WHERE kind = 'reserve' AND created_at < now() - interval '10 minutes';
```

### 每周

```sql
-- 权益即将到期（提前 3 天提醒）
SELECT user_id, plan_id, expires_at FROM public.entitlements
WHERE expires_at IS NOT NULL AND expires_at BETWEEN now() AND now() + interval '3 days';

-- 异常用量（疑似刷量）
SELECT user_id, sum(amount) AS chars FROM public.usage_ledger
WHERE metric = 'ai.chars' AND created_at > now() - interval '1 day'
GROUP BY user_id HAVING sum(amount) > 500000 ORDER BY chars DESC;
```

### 手工补删（客服场景）

```sql
-- 人工开通 / 续期一个月（补偿场景；未到期的从到期日往后加，保留原套餐）
INSERT INTO public.entitlements (user_id, plan_id, status, source, expires_at)
VALUES ('<uid>', 'plus_monthly', 'active', 'manual', now() + interval '30 days')
ON CONFLICT (user_id) DO UPDATE
  SET plan_id = CASE WHEN entitlements.status IN ('active','grace') AND entitlements.expires_at > now()
                     THEN entitlements.plan_id ELSE EXCLUDED.plan_id END,
      expires_at = greatest(entitlements.expires_at, now()) + interval '30 days',
      status = 'active', source = 'manual', updated_at = now()
  WHERE entitlements.expires_at IS NOT NULL;  -- 永久会员不动

-- 人工清数据（用户邮件要求但应用内注销失败时）
-- 走 account 云函数或：SELECT public.purge_user_data('<uid>');

-- 注销后账号即登记在 private.closed_accounts，该账号本人不能再写入云端（20261227000010）。
-- 用户反悔、账号记录又还没移除时，撤销登记即可重新使用（已删数据不会回来）：
DELETE FROM private.closed_accounts WHERE uid_hash = private.uid_hash('<uid>');
```

## 6.5 退款操作（本机一键原路退款 / 人工退款 + 系统自动降级）

**推荐：本机管理页「一键原路退款」（2026-12-27 起）**

1. `npm run admin` → 订单页或用户详情 → 已支付的微信/支付宝订单旁点 **一键原路退款**（需填原因）；
2. 本机服务端直接调渠道退款接口（微信 `/v3/refund/domestic/refunds`、支付宝 `alipay.trade.refund`），退回该订单剩余全部金额；
3. 渠道确认后（微信 `SUCCESS` / `PROCESSING`，支付宝 `fund_change=Y` 或退款查询为 `REFUND_SUCCESS`）才自动执行与「登记退款」相同的登记：`mark_order_refunded` + 扣减这笔订单的套餐天数 + 写审计（同一 `opId` 幂等），退款单号存进 `orders.raw_callback.refund`；微信「退款关闭 / 退款异常」、支付宝未确认时不登记、不扣会员，按页面提示处理；微信受理后又没退成的，微信会回调 `pay` 并发提醒邮件（会员已扣，不自动改回；见 `ADMIN_CONSOLE.md`），仍以商户平台为准；
4. 退款单号 `RF_<订单号>[_<已退金额分>]` 由订单状态决定，渠道侧按它幂等：网络失败后重试不会重复退钱；
5. 限制：只退整单剩余金额（不支持部分退款）；本机需在 `.env.local` 配渠道密钥（`--demo` 演示模式不可用）；手机在线后台同样可退，24 小时最多 5 笔、合计 300 元，两边共用退款单号，不会重复退钱。

历史方式（2026-10-31 起，仍保留可用）：渠道退款由人工在商户后台操作，退款成功后调用数据库函数留痕，系统自动降级（用户端没有退款接口；`pay` 的 `/internal/refund` 只接受管理后台的签名请求）。

```sql
-- 1) 在微信/支付宝商户后台完成退款
-- 2) 留痕（cents 为本次退款金额；累计退款不得超过订单金额）
SELECT public.mark_order_refunded('<order_id>', <cents>, '{"operator":"手工退款"}'::jsonb);

-- 3) 全额退款会自动：orders.status='refunded'，从 entitlements.expires_at 扣掉该订单的套餐天数；
--    扣完没有剩余才把会员置为 refunded、expires_at=now()，回落 free 额度
--    返回值 deducted_days = 本次扣减天数，downgraded = 会员是否已终止，expires_at = 扣减后的到期时间
-- 4) 误退需恢复权益：按上一节「人工开通一个月」处理，并在备注里写明原因
```

多笔订单叠加（2026-12-23 起按单扣减，迁移 `20261223000001_refund_per_order.sql`）：

- 只扣退掉的那一笔，其他订单、兑换码和人工延长的时长保留。例：月付 + 年付，第 5 天退月付，剩余 390 → 360 天，仍是 PRO。
- 会员中断过再重新购买的，退中断前的旧订单不扣天数（那笔时长早已用完）。后台延长也算会员期（2026-12-29 起，迁移 `20261229000026`，取自操作记录）：中断期由它接上的不算中断，退前一笔照常扣天数。
- 永久会员不受订单退款影响。部分退款只留痕，累计退满订单金额那一次才扣。
- 天数取当前 `plans.period_days`；改套餐周期前先处理完待退款订单。

### 收了钱但没法发货的订单（2026-12-26）

账号已注销、订单已退款后又到账、金额不符、永久会员多付这几种情况不会发货，原因写在该订单的
`raw_callback.unfulfilled`（`reason` / `channel_order_id` / `paid_cents` / `at`，同一笔只记第一次）。
每 10 分钟检查一次，有新的就发一封邮件给 `ADMIN_EMAIL`（同一笔只发一次）；两个管理后台的概览会显示待处理笔数。

处理：在商户后台退款 → 后台「订单 → 待处理的收款」点「标记已处理」。系统不会自动退款。
永久会员多付的那笔，也可以直接「登记退款」，退足后自动算处理完。

永久会员（`expires_at` 为空）下单、兑换会被直接拒绝（`already_permanent`），兑换码不消耗。

### 自动对账（2026-12-26，迁移 `20261226000016`）

`maintenance` 的触发器 `billing-reconcile` 每 10 分钟跑一次：有未结清的微信 / 支付宝订单就唤起 `pay` 的
`/pay/internal/reconcile` 逐笔查渠道，已付款的走 `settle_paid_order` 补发会员；有新的异常收款就唤起 `admin-console` 发邮件。
两个内部入口用 `CLOUDBASE_APIKEY` 做 HMAC 签名（`cloudbase/_shared/internal-call.ts`），没有新增环境变量；轮换该密钥时三个函数要一起更新。

- 下单 2 小时内每轮都查，之后每小时一次，到付款期限过后满 24 小时为止（支付宝的时限从打开收银台起算，会晚于本地过期）。
- 查不到结果时不关单；连续 6 次查不到会发邮件，请到商户后台核对。
- 后台概览出现「自动对账没有在运行」：超过 1 小时没有一轮完整跑完。先看 `maintenance` 的触发器与日志。
- 停用：删除触发器 `billing-reconcile`。渠道通知和收银台查单不受影响。

## 7. 回滚

> 线上现为 `enforce`。如发生误拦截，**回滚到 shadow 的路径仍然有效**：按下表首行把 `BILLING_MODE` 改回 `shadow` 并重新部署 `mimo-chat` 即可即时恢复；两段式计费代码保留，无需回退代码。

| 情形 | 操作 |
|---|---|
| 计费误拦截 | `BILLING_MODE=shadow` → 重新部署 mimo-chat（即时恢复） |
| 影子计量异常 | 停 mimo-chat 计量分支（`DELETE FROM usage_ledger WHERE period = ...`） |
| 权益误发 | `DELETE FROM public.entitlements WHERE user_id = ...` |
| 分享密码故障 | `UPDATE public.sibling_groups SET share_password_hash = NULL WHERE share_password_hash IS NOT NULL;` + 回滚 share-ssr |
| 迁移回滚 | 四张表与函数互不依赖，可直接 `DROP TABLE` / `DROP FUNCTION`；`share_password_hash` 列为独立新增，`DROP COLUMN` 不影响其它数据 |

## 8. 监控要点

| 指标 | 阈值 | 处置 |
|---|---|---|
| `record_usage` 失败率 | > 1% | 检查 usage_ledger 权限与 `record_usage` RPC 是否存在 |
| `consume_rate_limit` 失败 | 持续 | 该 RPC 异常会导致 AI 整体不可用（fail-closed），优先排查 |
| `get_share_secret` 失败 | 持续 | 分享页会返回 503（不降级放行） |
| 悬挂 reserve 数量 | > 100 | 客户端断连未 settle，检查 `settle_quota` 分支与补结算任务是否正常（两段式已接入） |
| 定时清理未执行 | > 25 小时 | 检查 maintenance 触发器状态（承诺日志 ≤12 个月） |

## 9. 平台侧计费项核实：云托管固定出口 IP（2026-11-10）

腾讯云站内信：**2026-12-01 00:00（北京时间）起，云托管固定出口 IP 结束公测并开始计费，1000 资源点/天，按环境计费**。

**结论：本环境未启用该能力，无扣费风险，控制台也没有可关闭的开关（本就关闭）。**

核实证据（只读）：

| 检查 | 实测结果 |
|---|---|
| `tcb cloudrun list -e ulink-d1g5srvjo54b1886a` | 空表，**0 个云托管服务** |
| `tcb api tcb DescribeCloudBaseRunServers --body '{"EnvId":"…","Limit":100}'` | **`TotalCount = 0`**（CLI 列表背后的权威接口） |
| `tcb api tcb DescribeCloudBaseRunResource` | `VpcId: ""`、`SubnetIds: []`，仅残留 `VirtualClusterId: cls-9tdt3upd`（无服务挂载的空集群） |
| `tcb fn detail <fn> --json`（14 个函数逐个） | 全部 `EipConfig: {"EipFixed":"FALSE","Eips":[]}`、`VpcConfig: {"VpcId":"","SubnetId":""}` |
| 仓库检索 | 无云托管运行时配置；`WORKER_URL` / `VIDEO_WORKER_TOKEN` **0 引用** |

依据官方文档 <https://docs.cloudbase.net/run/deploy/networking/staticip>：该能力配置在**云托管服务的「环境设置」**中，且「如果服务同时启用了 VPC 私有网络，公网请求会默认走 VPC，需要在 NAT 网关上做固定出口」。本环境既无服务也无 VPC → 该能力从未被创建，不产生费用。

**为什么会收到通知**：账号曾在 2026-10 为视频深度解析起过 `ulink-video-worker` 云托管服务（2026-11-01 已删除），平台按「曾使用云托管」的人群推送，不代表当前在用。

**自查路径（需要人工点两下确认）**：控制台 → 云开发 CloudBase → 对应环境 → 云托管，服务列表应为空；再看该页「环境设置」里的「固定公网 IP」卡片，应为未启用。

**若日后需要重启云托管**（例如复活视频解析 worker）：除实例时长费用外，一旦在服务「环境设置」里启用固定公网 IP，自 2026-12-01 起会额外按 **1000 资源点/天/环境** 计费。旧容器实现已于 2026-12-20 移出仓库。

> 备注：`DescribeBillSummaryByProduct` 等账单接口用当前 CLI 凭证无权限（`finance:*` 未授权），无法从账单侧反证；以上结论基于资源面证据。
