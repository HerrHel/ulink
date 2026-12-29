-- 注销后的账号不再接受写入（2026-12-27，依赖 20261226000013 的 private.uid_hash）
-- 账号记录要人工核验后才移除，期间其他设备仍持有登录态，会把「云端没有」当成「还没上传」，
-- 把整库书签重新传上来。注销时登记账号标识的不可逆哈希，满 1 年由定时清理删除（20261227000012）。
BEGIN;

CREATE TABLE IF NOT EXISTS private.closed_accounts (
  uid_hash  text PRIMARY KEY,
  closed_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE private.closed_accounts ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON private.closed_accounts FROM PUBLIC, anon, authenticated;
COMMENT ON TABLE private.closed_accounts IS '已注销账号，只存账号标识哈希；满 1 年删除';

-- 前端登录后查询：自己这个账号是否已注销
CREATE OR REPLACE FUNCTION public.my_account_closed()
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private
AS $$ SELECT EXISTS (SELECT 1 FROM private.closed_accounts WHERE uid_hash = private.uid_hash(auth.uid())) $$;
REVOKE ALL ON FUNCTION public.my_account_closed() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_account_closed() TO authenticated;

-- 注销后各表已无该账号的行，只需拦新增（upsert 同样会触发）。
-- 只拦用户本人发起的写入：后台封禁、备份恢复没有 auth.uid()，不受影响。
CREATE OR REPLACE FUNCTION private.reject_closed_account()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private AS $$
BEGIN
  IF auth.uid() IS NULL THEN RETURN NEW; END IF;
  -- 与 purge_user_data 的独占锁配对：注销进行中的写入等它提交，再按已注销拒绝
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('account:' || auth.uid(), 0));
  IF EXISTS (SELECT 1 FROM private.closed_accounts WHERE uid_hash = private.uid_hash(auth.uid())) THEN
    RAISE EXCEPTION 'account_closed' USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END $$;
REVOKE ALL ON FUNCTION private.reject_closed_account() FROM PUBLIC, anon, authenticated;

DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'public.bookmarks', 'public.sibling_groups', 'public.categories', 'public.custom_attributes',
    'public.data_history', 'public.link_check_history', 'public.user_security', 'public.vault_sync',
    'public.public_category_shares', 'public.ai_chat_sessions', 'public.ai_user_profiles',
    'public.deleted_item_graveyard', 'public.error_logs',
    'public.user_quota_tz', 'private.api_tokens', 'private.ext_consents', 'private.group_image_queue'
  ] LOOP
    -- 触发器按名称顺序执行：aa_ 开头，先于各表既有触发器
    EXECUTE format('DROP TRIGGER IF EXISTS aa_reject_closed_account ON %s', t);
    EXECUTE format('CREATE TRIGGER aa_reject_closed_account BEFORE INSERT ON %s FOR EACH ROW EXECUTE FUNCTION private.reject_closed_account()', t);
  END LOOP;
END $$;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
