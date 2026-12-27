# 备份范围、笔记图片与异地备份

## 每日备份里有什么

`maintenance` 每天 03:00 调 `fn_create_db_backup`，存进 `public.db_backup`，保留 30 天。

- `payload.tables`：`public` 下的业务表，整库恢复脚本处理这部分。
- `payload.private_tables`：开放 API 令牌、扩展同意记录、管理后台通行密钥、分享与漏斗统计、待清理图片登记。
- 不备份：限流计数、AI 扣费和退款的短期凭证。
- **不含**云存储里的图片。

账号注销时，两部分里属于该账号的行都会从历史备份中删掉。

### 取回 private 表

整库恢复脚本不动这部分。需要时手动执行（只补缺失的行，以 `ext_consents` 为例）：

```sql
INSERT INTO private.ext_consents
SELECT * FROM jsonb_populate_recordset(NULL::private.ext_consents,
  (SELECT payload->'private_tables'->'ext_consents' FROM public.db_backup WHERE day = '2026-12-25'))
ON CONFLICT DO NOTHING;
```

`api_tokens` 和 `admin_passkeys` 补回后，备份之后删掉的令牌、通行密钥会重新生效，执行完要逐条核对。

## 笔记图片

彻底删除组时，客户端只登记（`queue_group_image_delete`），`maintenance` 在 35 天后删除图片；
期间恢复这个组会撤销登记。移入私密空间不登记，别的笔记还引用着的图片也不删。
删除时处于离线的，图片会一直留着。

上线顺序：迁移 `20261226000040`、`000041` → `maintenance` 函数 → 前端。

## 本机异地备份

[只读拉取与离线文件恢复演练](RELIABILITY_DRILLS.md#异地恢复)可在独立内存数据库中逐表核对数据，无需写入生产库。

`scripts/pull-offsite-backup.mjs` 把最新一份每日备份拉到自己的电脑上加密保存。库或云环境没了，还能从这里取。

```powershell
node scripts/pull-offsite-backup.mjs --init
```

```powershell
node scripts/pull-offsite-backup.mjs
```

```powershell
node scripts/pull-offsite-backup.mjs --schedule
```

1. `--init`：设口令、生成密钥对，只做一次。**口令记进密码管理器，`private.pem` 另外复制一份到别处**；丢了任何一个，备份都打不开。
2. 不带参数：拉最新一份（当天已有就跳过），删掉超过 30 天的（最新一份总保留）。
3. `--schedule`：把脚本复制到存放目录，建计划任务每天 10:00 运行；电脑没开的话开机后补跑。脚本改过之后要重跑一次。

存放目录默认 `%USERPROFILE%\ulink-backups`（`ULINK_BACKUP_DIR` 可改），运行记录在 `pull.log`。
每天自动运行只用公钥，本机不存口令。`tcb` 登录失效时会拉取失败，偶尔看一眼 `pull.log`。

出事时取回：

```powershell
node scripts/pull-offsite-backup.mjs --decrypt "$env:USERPROFILE\ulink-backups\db-2026-12-26.ulbk" --out "$env:TEMP\ulink-backup.json"
```

得到的是 `payload` 原文（含全部用户数据，用完删掉）。库里数据和备份都没了时，先导入，再按整库恢复的流程走：

```powershell
node scripts/restore-db-backup.mjs --import "$env:TEMP\ulink-backup.json" --yes
```

```powershell
node scripts/restore-db-backup.mjs --day 2026-12-26 --apply --dry-run
```

```powershell
node scripts/restore-db-backup.mjs --day 2026-12-26 --apply --yes
```

- `--import` 只往 `db_backup` 写一行，同一天已有备份时拒绝；`--day` 用它打印出的日期。
- 全新的云环境要先执行全部迁移，并用 `VITE_CLOUDBASE_ENV_ID` 指过去。登录账号不在备份里，新环境的账号 id 对不上，需要另行处理。
- 导入的备份按日期轮转，超过 30 天的会在次日 03:00 被清掉，导入后当天恢复。
- 本地库演练过整条链路（`cloudbase/tests/offsite-backup.test.ts`），没有在线上做过。

本机最新一份超过 3 天时，每天运行的任务会弹窗提醒。

账号注销的清除够不到这些副本，所以只保留 30 天。
