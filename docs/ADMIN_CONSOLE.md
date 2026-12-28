# 线上管理后台（手机用）

> 状态：2026-12-22 已部署（写操作、指纹确认、独立域名）；2026-12-23 页面由 Cloudflare Pages 迁到腾讯云 EdgeOne Makers。电脑上的本机管理页见 `BILLING_OPS.md` §6。

手机浏览器打开 `https://admin.ulink.ren`，看概览、用户、订单、兑换码、反馈、报错，前台每 30 秒自动刷新；并能执行下面几种操作。

页面在 EdgeOne Makers 免费版（项目 `ulink-admin`，不含任何密钥）；请求经同项目的边缘函数 `admin-web/edge-functions/admin-console.js` 送到 CloudBase 接口 `https://ulink.ren/admin-console`，登录与权限全部由后者校验。

配色与圆角在打包时取自主站 `src/styles/tokens.css`，深浅色跟随手机系统；主站改色后重新构建并部署页面即可生效。字体用手机自带的，不下载主站字体。

| 部分 | 位置 |
| --- | --- |
| 登录、会话、取数与写操作逻辑（真源） | `cloudbase/_shared/admin-core.ts` |
| 接口（云函数） | `cloudbase/functions/admin-console/` |
| 页面与转发 / 构建 | `admin-web/` / `scripts/admin/build-web.mjs` → `admin-web/dist` |
| 数据库函数 | `cloudbase/migrations/20261222000001_admin_read.sql`（取数）、`20261222000002_admin_write.sql`（写操作、兑换码列表）、`20261222000003_admin_passkeys.sql`（指纹设备）、`20261225000003_admin_diag.sql`（用户诊断） |
| 绑定脚本 / 本地演示 | `scripts/admin/setup-online.mjs` / `scripts/admin/online-demo.mjs` |
| 测试 | `cloudbase/tests/admin-online.test.ts` |

## 能做的操作

| 操作 | 入口 | 限制 |
| --- | --- | --- |
| 创建兑换码 | 兑换码页 | 一次 10 个、24 小时 30 个，有效期 1～365 天（不能永久） |
| 作废兑换码 | 兑换码页 | 只能作废未使用的 |
| 延长会员 | 用户详情 | 一次最多 366 天 |
| 封禁 / 解封 | 用户详情 | 不能封管理员自己；封禁后不能用 AI、购买、兑换、新开分享 |
| 标记异常收款已处理 | 概览的提醒，或订单页「待处理的收款」 | 只做标记，不退款，不动订单状态与会员 |
| 登记退款 | 用户详情的订单里 | 只记账不打款；累计不超过订单金额，全额会扣掉这笔订单的天数，扣完没有剩余则终止会员 |

- 每次都要填原因或用途，并按一次指纹 / 刷脸，或输入一个没用过的动态码（登录刚用过的码也不行）。
- 全部操作合计 24 小时最多 30 次；动态码 15 分钟最多试 10 次、每天 40 次。上限写在 `admin_write` 里，要更多请用电脑。
- 业务改动与 `audit_log` 同一事务提交，按操作编号去重：没收到结果时直接再点一次，不会重复执行。
- 每次操作成功后发提醒邮件。完整的兑换码只在创建时显示一次，列表只有后四位，审计与邮件里都没有明文。

## 用户诊断（2026-12-25）

打开用户详情即自动分析：最上面是异常提醒，其次是数据概况与时间线；订单、后台记录、账号资料默认收起。

- 取数是只读函数 `admin_diag`，只返回数量、时间、类型，不含书签 / 分组 / 分类的标题、网址、备注；报错与反馈原文照旧可见。
- **登录过的设备**：`admin_devices` 读平台登录会话自带的 User-Agent（不新增收集），云函数归成「安卓手机 · 夸克」这样的大致名称后才返回，不含 IP、型号与版本。只供单个用户排查故障，**不要用来做统计、筛选或营销**（隐私政策对网络日志的用途限定）；没登录的访客与已过期的登录查不到。
- 后台不提供查看用户书签内容的功能，这是有意为之：需要看内容时请用户自己截图。
- 异常规则在 `admin-core.ts` 的 `diagnose()`：大量存入后几乎删光、短时间大量删除、书签全部被删、从没有书签、AI 同一提问重复扣次、1 分钟内扣 3 次以上、近 7 天报错、试用用完、注册当天后没有记录。
- 时间线由现存数据推算：同类记录前后相隔不超过 10 分钟合并；一条书签改多次只看得到最后一次；彻底删除后看不到当初何时存入；AI 扣次登记约一天后清理；反馈只能按留下的邮箱对上。

## 使用习惯（2026-12-24）

- 没绑指纹时概览顶部会提醒设置；验证码填满 6 位自动提交（登录用，写操作仍要手动点确认）。
- 返回键先关弹层、再回概览，概览上按两次才离开；下拉刷新已关闭（刷新会丢登录状态）。
- 看过的页面先显示旧内容再更新（只在内存里，退出即清空）；只读请求断网自动再试两次，登录与写操作不自动重发。
- 新建的兑换码没复制或分享就关闭时会先确认。

## 安全设计

- **指纹 / 面容（通行密钥，日常用）**：服务器只存公钥，指纹不离开手机。登录质询与操作质询分开；操作质询绑定这一项操作的完整内容，2 分钟内有效、只能用一次。绑定新设备必须输动态码并发邮件，最多 5 台。
- **两步登录（首次与备用）**：邮箱验证码（只发给 `ADMIN_EMAIL`，换回的账号 uid 必须等于 `ADMIN_UID`）→ 手机验证器动态码。
- **限次**：邮件每小时 5 封；邮箱验证码 15 分钟 10 次；动态码 15 分钟 5 次、每天 40 次，每个码只能用一次。
- **留痕**：新设备验证与登录写 `audit_log`（`admin_device` / `admin_login`），每次登录发提醒邮件。
- **固定入口**：函数只调用 `admin_read`、`admin_diag`、`admin_devices`、`admin_funnel`、`admin_codes`、`admin_write`、`admin_op_result`、`admin_passkey`、`consume_rate_limit`、`fn_audit_write`，不能执行任意 SQL。`admin_read` 标为 STABLE，数据库会拒绝其中的写入；不返回书签 / 笔记正文、密码、兑换码明文。
- **内部入口**：带 `x-ulink-internal` 签名的请求（来自 `maintenance`）只会触发异常收款提醒邮件，不返回业务数据；邮件不含用户邮箱。它另外只调用 `list_billing_alerts`、`mark_billing_alerts`。

### 与主站的隔离

云开发个人版只允许 1 个自定义域名（再绑会报 `QUOTA_EXCEEDED`），默认域名又会把网页强制变成下载，所以页面放在 EdgeOne Makers，用独立来源与主站隔开（不用 Cloudflare：域名已备案，解析到境外对备案的影响没有查到明确规定）：

- 接口只认 `Origin: https://admin.ulink.ren`，主站页面发来的请求一律 403，也不开放跨域。
- 不让浏览器直连接口：`ulink.ren` 的网关会去掉跨域响应头，要放行就得改安全域名名单；同源转发不用放宽任何设置。
- 会话凭证（2 小时）只存在后台页面的 JS 内存里，不进 Cookie / localStorage。刷新后要重新登录，这是有意的。
- 设备凭证（30 天）是只落在 `admin.ulink.ren` 的 HttpOnly Cookie，主站没有；单独拿它也读不到数据。
- 通行密钥绑定 `admin.ulink.ren`，主站和其他网站都用不了它。
- 页面 CSP 只允许连自己的域名，`frame-ancestors 'none'` 禁止内嵌，COOP 断开与其他窗口的引用。

### 剩余风险

- 后台数据会经过 EdgeOne 转发（函数本身不存储）。腾讯云账号能替换后台页面、改解析，等同后台入口，**必须开两步验证**。
- EdgeOne 会往 HTML 里自动插入平台脚本 `cdnstatic.tencentcs.com/edgeone/pages/assets/unified.js`；页面 CSP 只放行自己的脚本哈希，浏览器会拦下它（控制台有一条 CSP 报错，属正常）。**不要为消除报错放宽 `script-src`。**
- EdgeOne 自定义域名默认不强制 https，由 `admin-web/middleware.js` 把 http 一律 301 到 https。
- 动态码仍可能被假网站骗走；平时用指纹，只在 `admin.ulink.ren` 输动态码。每日上限和提醒邮件用来限制损失、尽早发现。
- CloudBase 接口仍可被直接访问，不受 EdgeOne 保护；接口靠登录、确认与限次把关。
- 函数里有 `CLOUDBASE_APIKEY`（与其他云函数相同），它本身能读写数据库；「只能做固定几种操作」由本函数代码保证。函数里没有腾讯云主密钥。

## 部署步骤

1. 应用迁移 `20261222000001`～`20261222000003`、`20261224000001`（转化统计）、`20261225000003`（用户诊断）、`20261225000004`（按注册周看存下自己书签的人数）、`20261225000005`（AI 结果采纳统计）、`20261229000010`（导入书签文件统计）、`20261226000001`（登录过的设备）与 `20261226000016`～`20261226000018`（异常收款）（先迁移，后部署函数）。
2. 首次：生成密钥并扫码（二维码等同密码，在自己的终端里运行）：`node scripts/admin/setup-online.mjs <管理员邮箱>`
3. 部署页面：`node scripts/admin/build-web.mjs`，再**进入 `admin-web/dist/` 目录**执行 `npx edgeone makers deploy . -n ulink-admin`（先 `npx edgeone login --site china`）。首次还要绑定自定义域名 `admin.ulink.ren`：加归属验证 TXT → 等平台分配 CNAME 目标 → 改解析 `admin CNAME admin.ulink.ren.pages.dnsoe5.com.` → **最后**才申请免费证书（目标分配前申请会丢失目标）。测试域名上登录会报「来源不对」，属正常。
4. 部署接口：`node scripts/deploy-cloudbase-fn.mjs admin-console`。若在更新环境变量时断网失败，加 `--env-only` 重跑。
5. 验收：用动态码登录一次，绑定指纹，刷新后用指纹登录；建一个兑换码再作废；确认提醒邮件都收到。

换域名时在 `.env.local` 设 `ADMIN_ORIGIN`（默认 `https://admin.ulink.ren`）后重新部署接口；通行密钥要重新绑定。

## 紧急停用

- 手机丢失或怀疑泄露：`node scripts/admin/setup-online.mjs <管理员邮箱> --reset`，再 `node scripts/deploy-cloudbase-fn.mjs admin-console --env-only`。部署完成后旧设备、旧验证器与所有指纹设备一起失效，需重新扫码、重新绑定。只想停用一台设备：在后台「概览 → 指纹 / 面容设置」里移除。
- 彻底关闭：在控制台删除 `/admin-console` 路由。

## 本地演示

`node scripts/admin/online-demo.mjs`，打开 http://localhost:4601/ （接口在 4602）。用假数据，不联网、不发邮件；登录信息打印在终端。
