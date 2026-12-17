# HTTP 入口层总账审计（2026-12-08）

> **上线状态（2026-12-15 补录）**：`20261208000001`～`000007` 已应用至生产 `ulink-d1g5srvjo54b1886a`（跳过已被 `20261210000002` / `20261215000001` 覆盖升级的 `000008`），`group_share_keys` 回填 18 行；受影响的 12 个云函数已部署并通过上游 HTTP 响应探活，`scripts/restore-db-backup.mjs` 的 `LATE_TABLES.group_share_keys` 已同步更新为 `2026-12-16`（提交 `9e666f8e`）。

范围：`cloudbase/functions/` 下全部 14 个云函数的入口层——逐个核对**鉴权顺序、CORS fail-closed、请求方法、请求体上限、上游超时、扣额 → 退额（reserve → settle）异常路径**；顺带闭环 `docs/DB_AUDIT_20261201.md` 登记的跨层尾巴：F-10 残余（token 账期）与 §局限（真实 PG 并发锁等待、零点边界）。

方法：通读 14 个 `index.js` 与共享真源（`cloudbase/_shared/*.ts`），按「请求从进来到每一个出口」逐条追踪：每个扣减点之后的每个失败出口是否退还、退到哪个键；每个外呼是否有超时；Origin 检查是否先于任何计数。数据库侧新增两套可执行验证：

- `cloudbase/tests/boundary.test.ts`（PGlite，17 项）：把额度时钟 `_quota_now()` 换成固定时刻，验证零点 / 月末前后一秒；
- `npm run test:pg-stress`（`scripts/pg-stress.mjs`）：`embedded-postgres` 起**与线上同版本的 PG 17.11**，48 路连接池打 10 个并发场景。

结论：发现 **14 项问题**（中 7 / 低 6 / 信息 1），全部修复；迁移 4 个（`20261208000001`～`000004`）。全量单测 6626 项、DB 契约 244 项（+1 项既有 `it.fails`）、真实 PG 压测 10/10 通过。

## 一、入口总账

「本轮」= 本次审计修复后的状态。顺序列从左到右即请求实际经过的顺序。

| 函数 | 入口顺序（鉴权 / 计数） | CORS | 方法 | 请求体上限 | 上游超时 | 扣额 → 退额 |
| --- | --- | --- | --- | --- | --- | --- |
| `account` | Origin → 方法 → 读体 → `purge` 验签；`pass_*` 匿名 PoW | http-kit，未配置即拒 | POST | 4KB | 验签外呼 5s（本轮） | 无额度 |
| `ai-api` | **Origin（本轮前移）** → 读体 → 离线验签 / 未验证池 / 在线兜底 → 分池桶 → 个人桶 → 日预算 → AI 访问权 | 环境变量，未配置回落主站白名单 | 按 action | 1MB（413） | MiMo 15s / 10s、Jina 6s、DNS 2.5s、验签 5s | 试用 / 每日次数：未产出 AI 结果即退，**按扣减当天退（本轮）** |
| `check-link` | Origin → **方法（本轮）** → 验签 → 分池桶 → 个人桶 → 读体 → 日额度 → 日预算 → 外呼 | ssrf-guard，未配置即拒 | POST | 100KB | 探测 10s、海外复核独立超时、验签 5s | `linkcheck.daily`：预算耗尽 / URL 非法 / 内部错误**退还（本轮）** |
| `edge-headers` | 无鉴权（静态反代，已不在入口路径） | 不发 CORS | GET / HEAD | 无请求体 | 静态源 8s | 无 |
| `extract-video` | **Origin（本轮）** → **方法（本轮）** → 读体 → `deep_status` / `deep_upload` 分支 → 验签 → 分池桶 → 匿名通行证 / IP 桶 → 日额度 → 日预算 → 外呼 | ssrf-guard，未配置即拒 | POST | 100KB | 平台 12s、worker 45s / 提交 15s / 状态 10s / health 3s、验签 5s | 同步日额度 5xx **退还（本轮）**；深度额度**按登记键精确退（本轮）** |
| `jina-proxy` | Origin → 方法 → 验签 → uid 桶 → 全局桶 → 日预算 → 读体 → DNS → 外呼 | ssrf-guard，未配置即拒 | POST | 100KB | Jina 12s、验签 5s | 无额度 |
| `maintenance` | 定时触发（事件函数） | — | — | — | RPC | 无 |
| `mimo-chat` | Origin → **方法（本轮）** → 验签（必须登录）→ uid 桶 → 日预算 → 读体 → guard → AI 访问权 → 每日次数 → 音频物化 → token 预扣 → 上游 → 结算 | mimo-guard，回落主站白名单 | POST | 2MB（**413，本轮**） | 上游 115s、音频 25s、验签 5s | 试用 / 每日次数 ≥400 退；token 预扣所有出口幂等结算；**服务端失败无输出按 0 结算（本轮）**；**按扣减当天退（本轮）** |
| `pay` | 回调：方法 → 读原文 → 验签；业务：Origin → 方法 → 读体 → action 白名单 → 验签 → 限流 | http-kit，未配置即拒 | POST | 128KB | **微信 / 支付宝 API 10s（本轮）**、验签 5s | 下单失败置 failed；查单超时不关单 |
| `redeem` | Origin → 方法 → 验签 → 读体 → uid 桶 → 全局桶 | http-kit，未配置即拒 | POST | 2KB | 验签 5s | 无 |
| `report-error` | Origin → 方法 → 读体 → 含密丢弃 → 全局计数 | 回落主站白名单 | POST | 1MB | — | 无；**外层兜底（本轮）** |
| `send-feedback` | Origin → GET 挑战 / POST → 读体 → PoW → IP 计数 → 全局桶 | 回落主站白名单 | GET / POST | 100KB | SMTP 20s | 无；**外层兜底（本轮）** |
| `share-admin` | Origin → 方法 → 验签 → 读体 → uid 桶 → scrypt | http-kit，未配置即拒 | POST | 4KB | 验签 5s | 无 |
| `share-ssr` | 方法 → 路径白名单 → RPC；密码 POST 三层限流 + 通行证 | 不发 CORS（同源） | GET / HEAD / POST | 表单 4KB | RPC | 无；**外层兜底（本轮）** |

`maintenance` 代码里保留了「HTTP 直调」分支（无鉴权），但目录没有 `scf_bootstrap`，部署形态是事件函数，网关不可达。**将来若给它加 bootstrap，必须先补鉴权**，否则任何人都能触发全库备份与清理。

## 二、发现与修复

| # | 级别 | 问题 | 修复 |
| --- | --- | --- | --- |
| H-01 | 中 | `cb-auth` 拉公钥 / userinfo **没有超时**（9 个函数共用）；且签名错、已过期的 JWT 仍会做 userinfo 在线兜底——每个伪造令牌都在限流之前放大成一次网关外呼 | 5s 超时；离线验签给出确定性否决（签名 / 有效期 / iss / aud / sub）时不再兜底，只有拿不到公钥、kid 不认识、非 JWT 才在线确认；userinfo uid 同样 trim |
| H-02 | 中 | 支付渠道 API（微信 `apiRequest`、支付宝 `queryOrder`）**没有超时**：网关挂起时前端每次查单都占住一个实例直到函数超时 | 10s 超时（环境变量可调）。超时错误无 `status`，查单路径按「不确定是否已付」保持 pending、绝不关单（既有语义） |
| H-03 | 中 | `mimo-chat` 上游非 2xx / 超时时**仍按输入长度结算 token**，与同一出口「退还试用 / 每日次数」自相矛盾；长对话一次 502 白扣数万 token | 服务端原因失败（≥500）且未输出任何字节时按 0 结算；客户端主动断连仍按实际计（上游已开工） |
| H-04 | 中 | 每日 / 每月功能额度**退还时重新计算「今天」**：23:59:59 扣、00:01 退，退到了新一天（昨天白扣、今天白送），月末同理退到下个月；时区 pending 恰在请求中途生效时同样退错 | `consume_daily_feature_quota` 回传 `day` / `month`，`refund_daily_feature_quota` 新增 `p_day` / `p_month`；`mimo-chat`、`ai-api`、`check-link` 原样带回（`20261208000003`） |
| H-05 | 中 | `extract-video` `deep_upload`：`submitWorkerJob` 返回 `{ok, …}` 对象从不返回 null，`if (!job)` 恒为假——worker 拒单时**回 200 + `{ok:false}` 且不退额度** | 按 `job.ok` 判断；明确拒单退额，超时（可能已入队）不退，与 `deep` 提交口径一致 |
| H-06 | 中 | 深度解析**异步失败退额**按「今天、昨天」依次调 `refund_deep_quota`，但它第一次调用就把 job 记为已退并返回 true——昨天提交的任务**永远退不到昨天**，且会退到今天的计数上 | 提交成功时登记 `(job_id, uid, 扣额键)`；失败时 `refund_deep_quota_job` 只认提交者本人、只退一次、只减登记的键（`20261208000004`）；旧逻辑仅留给登记前已提交的在途任务 |
| H-07 | 中 | `extract-video` 开放匿名通道，却只在预检时看 Origin：任意站点用 `text/plain` 简单请求即可借访客浏览器消耗匿名全局桶 / 匿名日额度并触发外呼（`check-link` / `jina-proxy` 早已拦截） | 带 Origin 且不在白名单 → 403，先于任何计数 |
| H-08 | 低 | `ai-api` 白名单外的 Origin 要等 handler 内的 cf-guard 才 403，此前已读完 1MB 请求体、扣了分池桶 / 个人桶 / 日预算和 AI 次数（再靠退还补回） | 入口先判 Origin |
| H-09 | 低 | `check-link` 扣完 `linkcheck.daily` 后，全局日预算耗尽（503）、URL 非法（400）、内部异常（500）**都不退**——免费档一天 3 次，拼错一个 URL 就吃掉一次 | 三个出口按扣减当天退还；一旦真正开始检测（含 SSRF 拒绝这类有效结果）不再退 |
| H-10 | 低 | `extract-video` 同步解析扣完日额度后，日预算耗尽 / 所有抓取通道失败 / 内部异常都不退（免费档 1 次 / 日） | 5xx 出口按扣减时的精确键退还（登录 uid 键；匿名的全局与 IP 键） |
| H-11 | 低 | `report-error`、`send-feedback`、`share-ssr` 没有外层兜底：RPC 网络层抛异常或渲染核对异常数据抛错时，async 处理器的 rejection 无人接住——Node 15+ **默认让进程直接退出**，同实例的其它请求一起断 | 外层 `.catch` 统一收口为 500 |
| H-12 | 低 | `mimo-chat` / `check-link` / `extract-video` 不限方法：GET 等会走完验签、扣桶、扣全局日预算（`check-link` 还扣日额度）才因空体被拒 | 非 POST 一律 405，先于任何计数 |
| H-13 | 低 | `settle_quota` 冲正行按**调用方传入的账期**记账：预扣与结算跨月（或调用方算错账期）时，预扣挂在上月、冲正记到下月，两个月都失真 | 冲正一律记到预扣行的账期；实际用量为负按 0（`20261208000001`） |
| H-14 | 信息 | `mimo-chat` 请求体超限回 400 `Invalid JSON`，且超限那一片仍被缓存 | 413 `body_too_large`，超限即停止缓存 |

## 三、DB_AUDIT 跨层尾巴

### F-10 残余：token 账期按账号时区（已闭环）

| 层 | 改动 |
| --- | --- |
| SQL | `reserve_quota(p_period = NULL)` 由库按 `_quota_month(uid)` 定账期并在返回值带回 `period`；显式传账期仍兼容。`settle_quota` 冲正记到预扣行账期。`my_ai_access` / `ai_quota_check` 读同一账期，`monthly_resets_at` = `requests_month_resets_at` = 账号时区下月 1 日 0 点（`ai_quota_check` 新增 `resets_at`） |
| 云函数 | `mimo-chat` 预扣传 `p_period: null`，用返回的 `period` 做影子计量；未预扣的请求（试用）影子计量仍按北京年月分桶 |
| 前端 | 无需改动：额度胶囊与设置页本就展示服务端给的重置时刻（`requestsMonthResetsAt \|\| monthlyResetsAt`），两者现在恒等 |

过渡：切换当月，北京与账号时区的 `YYYY-MM` 只在月末前后若干小时内不同；这几个小时里已记在北京账期的 token 不会进入新账期（对用户只会多给、不会多扣）。

### 零点边界（PGlite，`boundary.test.ts`）

额度日历的五个工具函数（`_effective_quota_tz` / `_quota_today` / `_quota_month` / `_next_local_midnight` / `_next_local_month_start`）改为取 `public._quota_now()`。生产定义就是 `SELECT now()`，**不读任何 GUC**（生产没有可被调用方拨动的时间旋钮），API 角色不可调用；测试在快照副本里替换它。覆盖：

- 北京 2026-12-31 23:59:59.5 扣、2027-01-01 00:00:01 退（跨日 + 跨月 + 跨年）：带回 `day` / `month` 精确退回，新一天的计数不受影响；不带回的旧调用确实退到了新一天（对照用例，钉住旧缺陷）；
- 账号时区决定零点（同一绝对时刻，Kiritimati 已是次日）；
- 洛杉矶用户在北京已换月、本地未换月时预扣 → 记在本地月；跨过本地月界后新账期从 0 开始；
- 月末最后一秒预扣、次月第一秒结算（调用方传了错的新账期）→ 冲正仍记回上月；
- 时区 pending 到点前一秒仍按旧时区、到点即切换，且不凭空多出一天；
- 深度解析：昨天提交今天失败退回昨天的键、只退一次、只认本人、注销清理覆盖登记行。

### 真实 PG 并发（`npm run test:pg-stress`，PG 17.11，连接池 48）

| 场景 | 结果 |
| --- | --- |
| S1 同一账号 64 路并发预扣 | 恰好放行 8 笔（= 上限 / 单笔），账本合计正好等于上限；p99 203ms（咨询锁串行 + 排队） |
| S2 同一 ref 32 路并发结算 | 只落 1 行冲正 |
| S3 12 账号 × 40 次预扣 + 结算风暴（960 事务） | 每个账号账本净额 = 实际用量之和；冲正全部落在预扣账期；零死锁 |
| S4 400 路并发扣每日次数（上限 300） | 恰好放行 300，月度计数 300；并发精确退还后月度归零、无负数 |
| S5 120 路并发扣终身试用（30 次） | 恰好 30；并发退还后 0、无负数 |
| **S6 限流计数清理死锁（F-08 实测）** | 每事务连扣两个已过期键（同 `consume_daily_feature_quota`），1500 事务：**修复前写法 143 次死锁（40P01）、p99 11.2s、最长 22.5s；现行写法 0 次、p99 7.5ms** |
| S7 支付回调 16 路并发重放 | 只履约 1 次（权益 +30 天）；同用户两单并发结算权益正好叠加 60 天 |
| S8 8 个账号并发公开同一 gid（F-02） | 只有 1 行公开 |
| **S9 零点翻转 × 并发** | 240 路并发扣减途中把时钟拨过零点：124 笔记在 12-31、116 笔记在 01-01，每笔返回的 day 与实际计入的键一致；按返回值并发退还后全部归零。若按旧方式「退还时重算今天」，**124 笔会退错日子** |
| S10 同账号 200 路并发预扣（锁等待画像） | 最多 47 个会话同时在等锁（= 池满），无超时 / 死锁，p99 19ms |

F-08 在 DB_AUDIT 里只能做静态断言；S6 第一次给出了实测证据：旧写法在真实并发下确实会互等死锁，修复有效。

## 四、上线

部署顺序（**先迁移、后函数**）：

1. 迁移 `20261208000001` → `000002` → `000003` → `000004`（每个 < 10KB，满足 `tcb db execute` 单批限制）。全部向后兼容：旧版云函数显式传账期、不传 `p_day` 都照旧工作；`refund_daily_feature_quota` 改签名（DROP 旧的二参版本后建四参带默认值版本），旧调用方按命名参数调用会自动落到新函数。
2. 云函数（任意顺序）：`mimo-chat`、`ai-api`、`check-link`、`extract-video`、`pay`、`report-error`、`send-feedback`、`share-ssr`，以及共用 `cb-auth` 的 `account`、`jina-proxy`、`redeem`、`share-admin`。**`mimo-chat` 必须在迁移 `000001` 之后**：新版传 `p_period = null`，旧库会因账期为 NULL 写入失败（→ 503）。
3. 部署后按 `verify-fn-after-deploy` 惯例核对上游状态码，并抽查：PRO 账号 `my_ai_access` 的 `monthly_resets_at` 与 `requests_month_resets_at` 相等。

**追加：组分享 key 解耦（DB_AUDIT F-02 残余根治，同日完成）**

1. 迁移 `20261208000005` → `000006` → `000007` → `000008`，每个都小于 10KB，**严格按序**执行。每一步之后的中间态都自洽：
   - 000005 回填 key，触发器仍保留撞号拦截；
   - 000006 起取数只认登记表；
   - 000007 放开撞号；
   - 000008 补备份与注销。

   上线前建议先跑一次只读核查（同 F-02 部署前那条 SQL）：`SELECT count(*) FROM sibling_groups WHERE is_public AND deleted_at IS NULL`。000005 执行后，`group_share_keys` 的行数应与这个数相等。
2. 云函数 `share-ssr`（`/go` 与接管数据改用链接段）。迁移之前或之后部署都可以：存量公开组的链接段就是 gid，行为不变。
3. 前端随 CI 发版，必须在 000007 之后：前端靠 RPC `get_my_group_share_keys` 拼链接，旧后端上会回退 gid，不报错。
4. 抽查：
   - 用两个账号各公开一份「上手指南」，两条链接各自打开自己的内容；
   - 一方取消公开后，另一方的链接不受影响，取消方的旧链接显示「分享不存在」。
5. `scripts/restore-db-backup.mjs` 的 `LATE_TABLES.group_share_keys` 暂定 `2026-12-31`，上线后改成上线次日。

## 五、未修 / 残余

- `mimo-chat` 每日次数 RPC 故障仍 **fail-open**（只记日志），`ai-api` 是 fail-closed；token 预扣（fail-closed）兜住成本，所以暂不改，但两处口径不一。
- `extract-video` 的视频日额度、`check-link` 自动巡检上限仍是函数自拼的北京时间日期键，不在账号时区体系内（界面不展示，影响小）。
- `refund_deep_quota` 的合成 job_id（同步失败 / 同步解析退额）会在 `private.deep_quota_refunds` 持续累积，没有定期清理；量级是「每次失败一行」。
- `ai-api` 先读请求体再验签（为了「413 超大请求不白扣次数」的取舍）；`jina-proxy` 先扣全局日预算再读体（非法 JSON 也消耗一次预算）。
- `send-feedback` PoW 认领的 RPC 出错时回 400 `pow_required`（附新挑战）而不是 503，客户端会重解一次再失败。
- `account` 注销、`share-admin` 的 `get` 动作没有限流（都要求验签，且幂等 / 只读）。
- 客户端在上游已开工后主动断连，`mimo-chat` 仍按实际（含输入）计 token——这是设计取舍，不是漏网。
- F-13（`report-error` 全局限流键）按设计保留，见 DB_AUDIT。
