# 线上只读管理后台（手机用）

> 状态：2026-12-22 已部署。电脑上能做写操作的本机管理页见 `BILLING_OPS.md` §6。

手机浏览器打开 `https://ulink.ren/admin-console`，看概览、用户、订单、反馈、报错，前台每 30 秒自动刷新。没有任何写操作。

| 部分 | 位置 |
| --- | --- |
| 登录、会话、取数逻辑（真源） | `cloudbase/_shared/admin-core.ts` |
| 云函数与页面 | `cloudbase/functions/admin-console/` |
| 数据库函数 | `cloudbase/migrations/20261222000001_admin_read.sql` |
| 绑定脚本 / 本地演示 | `scripts/admin/setup-online.mjs` / `scripts/admin/online-demo.mjs` |
| 测试 | `cloudbase/tests/admin-online.test.ts` |

## 安全设计

- **两步登录**：邮箱验证码（只发给 `ADMIN_EMAIL`，换回的账号 uid 必须等于 `ADMIN_UID`）→ 手机验证器动态码。
- **限次**：邮件每小时 5 封；邮箱验证码 15 分钟 10 次；动态码 15 分钟 5 次、每天 40 次，每个码只能用一次。
- **留痕**：新设备验证与登录写 `audit_log`（`admin_device` / `admin_login`），每次登录发提醒邮件。
- **只读**：函数只调用 `admin_read`、`consume_rate_limit`、`fn_audit_write`。`admin_read` 标为 STABLE，数据库会拒绝其中的写入；不返回书签 / 笔记正文、密码、兑换码。

### 与主站同域的隔离

云开发个人版只允许 1 个自定义域名（再绑会报 `QUOTA_EXCEEDED`），所以后台没有独立子域，与主站同源。主站脚本发出的请求会自动带 Cookie、`Origin` 也相同，**这两样都不能当作登录凭据**：

- 会话凭证（2 小时）只存在后台页面的 JS 内存里，不进 Cookie / localStorage。刷新或重开页面要重新输动态码，这是有意的，不要为了省事把它持久化。
- 设备凭证（30 天）是 HttpOnly Cookie，路径限定 `/admin-console`，单独拿它读不到数据。
- `Cross-Origin-Opener-Policy: same-origin` 断开与主站窗口的引用；CSP `frame-ancestors 'none'` 禁止内嵌（网关会把 `X-Frame-Options` 改成 `SAMEORIGIN`，起作用的是 CSP，网关的 CSP 规则须保持「仅不存在时添加」）。

### 剩余风险

- 主站若被植入脚本，仍可能伪造一个假的后台登录页骗取动态码。只从自己存的书签打开后台，不要从主站内的链接进入。
- 函数里有 `CLOUDBASE_APIKEY`（与其他云函数相同），它本身能读写数据库；「只读」由本函数代码保证。函数里没有腾讯云主密钥。
- 以后要加写操作，先换成独立域名，并且每次写操作重新验证动态码。

## 部署步骤

1. 应用迁移 `20261222000001_admin_read.sql`。
2. 生成密钥并扫码（二维码等同密码，在自己的终端里运行）：`node scripts/admin/setup-online.mjs <管理员邮箱>`
3. 部署：`node scripts/deploy-cloudbase-fn.mjs admin-console`。若在更新环境变量时断网失败，加 `--env-only` 重跑；首次部署时后台在此期间会拒绝所有请求。
4. 验收：完整登录一次，收到提醒邮件，五个页面都有数据。

换域名时在 `.env.local` 设 `ADMIN_ORIGIN`（默认 `https://ulink.ren`）后重新部署。

## 紧急停用

- 手机丢失或怀疑泄露：`node scripts/admin/setup-online.mjs <管理员邮箱> --reset`，再 `node scripts/deploy-cloudbase-fn.mjs admin-console --env-only`。部署完成后旧设备与旧验证器失效，需重新扫码。
- 彻底关闭：在控制台删除 `/admin-console` 路由。

## 本地演示

`node scripts/admin/online-demo.mjs`，打开 http://127.0.0.1:4601/admin-console 。用假数据，不联网、不发邮件；登录信息打印在终端。
