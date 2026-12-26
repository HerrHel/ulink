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

上线顺序：迁移 `20261226000040` → `maintenance` 函数 → 前端。

## 异地备份（方案，未实现）

现状：备份和正式数据在同一个库，库或云环境没了就一起没了。

建议：在自己的电脑上每天拉一份最新备份，加密后保存。

- 做法：脚本用 `tcb db execute` 读最新一份 `db_backup`，gzip 后用 AES-256-GCM 加密（口令只在本机），保留 30 份，Windows 计划任务执行。
- 优点：不花钱、不增加新的云账号；缺点：电脑不开机就没有当天的。
- 另一种：`maintenance` 加密后传到另一家对象存储。全自动，但要开账号、付费、多管一套密钥，并在隐私政策里写明。

两种都涉及全部用户数据。账号注销的清除够不到异地副本，所以异地副本保留期不应超过 30 天。
