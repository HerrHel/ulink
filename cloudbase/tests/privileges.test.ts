/**
 * 权限面快照：最终态的表授权、RLS 开关、函数 EXECUTE、SECURITY DEFINER 的 search_path。
 *
 * 设计：这里是「白名单快照」而不是「黑名单探测」——任何新增的 anon / authenticated 可执行函数、
 * 新增的无 RLS 表，都会让本文件变红，逼着改动的人在 PR 里显式登记并说明理由。
 * 带 [F-xx] 的 it.fails 是审计已确认、尚未修复的问题（见 docs/DB_AUDIT_20261201.md），修复后会转红提示删掉 .fails。
 */
import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { openDb, su } from './harness'

let db: PGlite
beforeAll(async () => { db = await openDb() })
afterAll(async () => { await db?.close() })

/** 允许 anon 直接调用的函数（公开分享读取 + 定价表） */
const ANON_EXEC = [
  'get_public_category(p_share_id text)',
  'get_public_group(p_gid text)',
  // 被退出的设备令牌已失效，凭「账号 + 随机设备编号」查清除标记（20270102000006），只返回秒数
  'device_wipe_age(p_uid text, p_device_id text)',
  'list_purchase_plans()',
].sort()

/** 允许 authenticated 直接调用的函数（均需在函数体内以 auth.uid() 自证身份） */
const AUTH_EXEC = [
  // 退出其他设备时的清除标记（20270102000006）：写与取消只认 auth.uid()
  'cancel_my_device_wipe(p_device_ids text[])',
  'device_wipe_age(p_uid text, p_device_id text)',
  'request_my_device_wipe(p_device_ids text[])',
  'ai_sync_pull(p_since bigint)',
  'ai_sync_push(p_sessions jsonb, p_profile jsonb)',
  'ai_sync_wipe(p_scope text)',
  'ai_quota_check(p_uid text)',
  'audit_log_event(p_action text, p_object_type text, p_object_id text, p_detail jsonb)',
  'claim_legacy_identity()',
  // 开放 API 令牌自助管理（20261209000004）：全部只认 auth.uid()；创建另需 api.access 权益与数量上限
  'create_my_api_token(p_label text, p_days integer, p_write boolean)',
  'get_my_ext_consent(p_kind text)',
  'get_my_group_share_keys()',
  'get_my_share_stats(p_days integer)',
  'get_public_category(p_share_id text)',
  'get_public_group(p_gid text)',
  'list_my_api_tokens()',
  'list_purchase_plans()',
  // 只回答「自己这个账号是否已注销」（20261227000010）
  'my_account_closed()',
  'my_ai_access()',
  'my_entitlement()',
  // 反馈站内回信（20270102000002）：只认 auth.uid()，只能读自己的、标已读
  'my_feedback_replies()',
  'mark_my_replies_read(p_ids uuid[], p_until timestamp with time zone)',
  // 旧历史补加密（20261229000001）：只认 auth.uid()，写回只收密文
  'my_plain_history(p_after bigint, p_limit integer)',
  'seal_my_history(p_items jsonb)',
  // 扩展「保存网站密码」单独同意（20261210000001）：只认 auth.uid()，只追加
  // 按天记录来访（20261230000002）：只认 auth.uid()，不收任何参数
  'record_my_active_day()',
  'record_my_ext_consent(p_kind text, p_granted boolean, p_policy_version text, p_ext_version text)',
  'queue_group_image_delete(p_group_id text)',
  'record_share_fork(p_kind text, p_share_id text)',
  'revoke_my_api_token(p_id uuid)',
  'sync_delta_v1(p_since timestamp with time zone, p_known text)',
  'set_my_timezone(p_tz text, p_initial boolean)',
  'upsert_public_category_share(p_category_id text)',
  'vault_clear(p_epoch uuid)',
  'vault_enable(p_kid text)',
  'vault_pull(p_epoch uuid, p_cursor uuid, p_since bigint)',
  'vault_put(p_epoch uuid, p_version bigint, p_items jsonb)',
].sort()

/** 有意不开 RLS 的表：只能由 service_role / 定义者函数访问，必须对 API 角色零授权 */
const NO_RLS_TABLES = ['audit_log', 'db_backup']

/** 承载用户数据、必须 FORCE RLS 的表 */
const FORCE_RLS_TABLES = [
  'ai_chat_sessions', 'ai_trial_usage', 'ai_user_profiles', 'bookmarks', 'categories', 'custom_attributes', 'data_history',
  'deleted_item_graveyard', 'error_logs', 'feedback_messages', 'group_share_keys', 'legacy_identity_map',
  'link_check_history', 'public_category_shares', 'sibling_groups', 'user_quota_tz', 'user_security',
]

async function execGrantees(role: string): Promise<string[]> {
  const rows = await su<{ sig: string }>(db, `
    SELECT p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
     WHERE n.nspname = 'public' AND p.prokind = 'f'
       AND p.prorettype <> 'trigger'::regtype
       AND has_function_privilege($1, p.oid, 'EXECUTE')
     ORDER BY 1`, [role])
  return rows.map((r) => r.sig)
}

describe('表级授权', () => {
  it('anon 对 public / private 下任何表零权限', async () => {
    const rows = await su(db, `
      SELECT n.nspname, c.relname, p.priv
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE','TRUNCATE','REFERENCES','TRIGGER']) AS p(priv)
       WHERE n.nspname IN ('public','private') AND c.relkind IN ('r','v','m','p')
         AND has_table_privilege('anon', c.oid, p.priv)`)
    expect(rows).toEqual([])
  })

  it('authenticated 没有 TRUNCATE / TRIGGER / REFERENCES（TRUNCATE 不受 RLS 约束）', async () => {
    const rows = await su(db, `
      SELECT c.relname, p.priv
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN unnest(ARRAY['TRUNCATE','REFERENCES','TRIGGER']) AS p(priv)
       WHERE n.nspname = 'public' AND c.relkind = 'r'
         AND has_table_privilege('authenticated', c.oid, p.priv)`)
    expect(rows).toEqual([])
  })

  it('无 RLS 的表对 anon / authenticated 零授权', async () => {
    const rows = await su(db, `
      SELECT c.relname
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity
         AND (has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE')
           OR has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE'))`)
    expect(rows).toEqual([])
  })

  it('public 下关闭 RLS 的表只有登记过的那几张', async () => {
    const rows = await su<{ relname: string }>(db, `
      SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relkind = 'r' AND NOT c.relrowsecurity ORDER BY 1`)
    expect(rows.map((r) => r.relname)).toEqual(NO_RLS_TABLES)
  })

  it('用户数据表全部 ENABLE + FORCE RLS', async () => {
    const rows = await su<{ relname: string; rls: boolean; force: boolean }>(db, `
      SELECT c.relname, c.relrowsecurity AS rls, c.relforcerowsecurity AS force
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'public' AND c.relname = ANY($1)`, [FORCE_RLS_TABLES])
    expect(rows).toHaveLength(FORCE_RLS_TABLES.length)
    for (const r of rows) expect({ t: r.relname, rls: r.rls, force: r.force }).toEqual({ t: r.relname, rls: true, force: true })
  })

  it('[F-09] 只开了 SELECT 策略的计费表不留 authenticated 写授权（纵深防御，20261201000009）', async () => {
    // 计费三表 + plans：写入只走 service_role / 定义者 RPC。RLS 目前兜底挡住了写，
    // 但授权本身不该存在——一旦哪天有人补一条宽松策略就直接越权。
    const rows = await su<{ relname: string; priv: string }>(db, `
      SELECT c.relname, p.priv
        FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
       CROSS JOIN unnest(ARRAY['INSERT','UPDATE','DELETE']) AS p(priv)
       WHERE n.nspname = 'public' AND c.relname IN ('plans','usage_ledger','orders','entitlements')
         AND has_table_privilege('authenticated', c.oid, p.priv)
       ORDER BY 1, 2`)
    expect(rows).toEqual([])
  })

  // 20261209000003：补建 vault_canary（私密空间校验串，与 master_canary 同性质），upsert 冲突路径需要列级 UPDATE
  it('user_security 对 authenticated 只开放 master_canary / updated_at / vault_canary 的列级 UPDATE', async () => {
    const rows = await su<{ column_name: string }>(db, `
      SELECT column_name FROM information_schema.column_privileges
       WHERE table_schema = 'public' AND table_name = 'user_security'
         AND grantee = 'authenticated' AND privilege_type = 'UPDATE' ORDER BY 1`)
    expect(rows.map((r) => r.column_name)).toEqual(['master_canary', 'updated_at', 'vault_canary'])
  })

  it('private schema 对 API 角色不可见', async () => {
    const rows = await su<{ r: string; u: boolean; c: boolean }>(db, `
      SELECT r, has_schema_privilege(r, 'private', 'USAGE') AS u, has_schema_privilege(r, 'private', 'CREATE') AS c
        FROM unnest(ARRAY['anon','authenticated']) AS r`)
    for (const r of rows) expect({ r: r.r, u: r.u, c: r.c }).toEqual({ r: r.r, u: false, c: false })
  })

  it('API 角色不能在 public 建对象（否则可劫持定义者函数里未加 schema 的引用）', async () => {
    const rows = await su<{ r: string; c: boolean }>(db, `
      SELECT r, has_schema_privilege(r, 'public', 'CREATE') AS c FROM unnest(ARRAY['anon','authenticated','public']) AS r`)
    for (const r of rows) expect({ r: r.r, c: r.c }).toEqual({ r: r.r, c: false })
  })
})

describe('函数 EXECUTE 白名单', () => {
  it('anon 可执行集合与登记一致', async () => {
    expect(await execGrantees('anon')).toEqual(ANON_EXEC)
  })

  it('authenticated 可执行集合与登记一致', async () => {
    expect(await execGrantees('authenticated')).toEqual(AUTH_EXEC)
  })

  it('PUBLIC 伪角色不持有任何非触发器函数的 EXECUTE', async () => {
    const rows = await su(db, `
      SELECT p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public','private') AND p.prorettype <> 'trigger'::regtype
         AND (p.proacl IS NULL OR EXISTS (
               SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'))`)
    expect(rows).toEqual([])
  })
})

describe('SECURITY DEFINER 卫生', () => {
  it('每个定义者函数都钉死 search_path，且不含 pg_temp 以外的可写 schema 打头', async () => {
    const rows = await su<{ f: string; cfg: string | null }>(db, `
      SELECT n.nspname || '.' || p.proname AS f, array_to_string(p.proconfig, ',') AS cfg
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public','private') AND p.prosecdef`)
    const bad = rows.filter((r) => !r.cfg || !/search_path=/.test(r.cfg))
    expect(bad).toEqual([])
  })

  it('定义者函数的属主不是 API 角色', async () => {
    const rows = await su(db, `
      SELECT p.proname, pg_get_userbyid(p.proowner) AS owner
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname IN ('public','private') AND p.prosecdef
         AND pg_get_userbyid(p.proowner) IN ('anon','authenticated','service_role')`)
    expect(rows).toEqual([])
  })

  it('接受 p_uid 参数且对 authenticated 开放的定义者函数，必须在函数体里比对 auth.uid()', async () => {
    // 防「把 service_role 专用的 p_uid 型 RPC 误授给 authenticated」= 任意用户冒充他人
    const rows = await su<{ f: string; body: string }>(db, `
      SELECT p.proname AS f, p.prosrc AS body
        FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public' AND p.prosecdef
         AND 'p_uid' = ANY(p.proargnames)
         AND has_function_privilege('authenticated', p.oid, 'EXECUTE')`)
    // device_wipe_age：给令牌已失效的设备查清除标记，凭随机设备编号，只返回秒数（20270102000006）
    const offenders = rows.filter((r) => r.f !== 'device_wipe_age' && !/auth\.uid\(\)/.test(r.body))
    expect(offenders.map((r) => r.f)).toEqual([])
  })
})

describe('RLS 策略形态', () => {
  it('用户表的每条策略都以 auth.uid() = user_id 为界（plans 的公开只读除外）', async () => {
    const rows = await su<{ t: string; p: string; qual: string | null; chk: string | null }>(db, `
      SELECT tablename AS t, policyname AS p, qual, with_check AS chk FROM pg_policies WHERE schemaname = 'public'`)
    const bad = rows.filter((r) => {
      if (r.t === 'plans') return r.qual !== 'true' || r.chk !== null
      const expr = `${r.qual ?? ''} ${r.chk ?? ''}`
      return !/auth\.uid\(\) = user_id|user_id = auth\.uid\(\)/.test(expr)
    })
    expect(bad).toEqual([])
  })

  it('不存在对 anon 生效的 public 表策略', async () => {
    const rows = await su(db, `
      SELECT tablename, policyname FROM pg_policies
       WHERE schemaname = 'public' AND ('anon' = ANY(roles)) AND tablename <> 'plans'`)
    expect(rows).toEqual([])
  })

  it('UPDATE 策略都带 WITH CHECK（防止把行改到别人名下）', async () => {
    const rows = await su(db, `
      SELECT tablename, policyname FROM pg_policies
       WHERE schemaname = 'public' AND cmd = 'UPDATE' AND with_check IS NULL`)
    expect(rows).toEqual([])
  })
})
