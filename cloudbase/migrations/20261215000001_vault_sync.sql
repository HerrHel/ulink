BEGIN;
-- 每次清空后必须显式重新开启。旧设备不能把已删除的云端副本重新创建。
CREATE TABLE public.vault_sync (
  user_id text PRIMARY KEY REFERENCES public.user_security(user_id) ON DELETE CASCADE,
  epoch uuid NOT NULL DEFAULT gen_random_uuid(),
  kid text NOT NULL,
  version bigint NOT NULL DEFAULT 0
);
CREATE TABLE public.vault_items (
  user_id text NOT NULL REFERENCES public.vault_sync(user_id) ON DELETE CASCADE,
  id uuid NOT NULL,
  rev bigint NOT NULL,
  payload jsonb NOT NULL,
  size integer NOT NULL,
  deleted boolean NOT NULL,
  changed_at_version bigint NOT NULL,
  PRIMARY KEY(user_id,id)
);
ALTER TABLE public.vault_sync ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.vault_items ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.vault_sync, public.vault_items FROM PUBLIC, anon, authenticated;

-- 旧设备重新设置保险柜时，不能覆盖仍有密文依赖的密钥信封。
CREATE FUNCTION private.guard_vault_key() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.vault_sync WHERE user_id=OLD.user_id AND
      (kid IS DISTINCT FROM NEW.vault_canary->>'kid' OR
       jsonb_typeof(NEW.vault_canary->'wrapped_rk') IS DISTINCT FROM 'object')) THEN
    RAISE EXCEPTION 'vault_key_mismatch';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER guard_vault_key BEFORE UPDATE OF vault_canary ON public.user_security
FOR EACH ROW EXECUTE FUNCTION private.guard_vault_key();

CREATE FUNCTION public.vault_enable(p_kid text) RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
DECLARE u text := auth.uid(); c jsonb; e uuid;
BEGIN
  SELECT vault_canary INTO c FROM public.user_security WHERE user_id=u FOR UPDATE;
  IF u IS NULL OR p_kid IS NULL OR c->>'kid' IS DISTINCT FROM p_kid OR c->>'v' IS DISTINCT FROM '2'
     OR jsonb_typeof(c->'wrapped_rk') IS DISTINCT FROM 'object'
     OR jsonb_typeof(c->'wrapped_pw') IS DISTINCT FROM 'object' THEN
    RAISE EXCEPTION 'vault_key_mismatch';
  END IF;
  SELECT epoch INTO e FROM public.vault_sync WHERE user_id=u AND kid=p_kid;
  IF e IS NULL THEN
    IF private._api_features(u)->>'vault.sync' IS DISTINCT FROM '1' THEN
      RETURN '{"error":"not_entitled"}';
    END IF;
    INSERT INTO public.vault_sync(user_id,kid) VALUES(u,p_kid) RETURNING epoch INTO e;
  END IF;
  RETURN jsonb_build_object('epoch',e);
END $$;

CREATE FUNCTION public.vault_pull(p_epoch uuid, p_cursor uuid DEFAULT NULL, p_since bigint DEFAULT 0) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE u text := auth.uid(); v bigint; rows_json jsonb;
BEGIN
  SELECT version INTO v FROM public.vault_sync WHERE user_id=u AND epoch=p_epoch FOR SHARE;
  IF NOT FOUND THEN RETURN '{"error":"disabled"}'; END IF;
  -- 先按密文字节划页，再读取 TOAST 大字段。单条超出分页预算时独占一页。
  WITH candidates AS (
    SELECT id,size FROM public.vault_items WHERE user_id=u AND changed_at_version>p_since
      AND (p_cursor IS NULL OR id>p_cursor) ORDER BY id LIMIT 64
  ), sizes AS (
    SELECT id,sum(size) OVER (ORDER BY id) AS bytes,row_number() OVER (ORDER BY id) AS pos FROM candidates
  )
  SELECT coalesce(jsonb_agg(r ORDER BY r.id),'[]') INTO rows_json FROM (
    SELECT id,rev,payload,deleted FROM public.vault_items WHERE user_id=u
      AND id IN (SELECT id FROM sizes WHERE bytes<=368640 OR pos=1)
  ) r;
  RETURN jsonb_build_object('version',v,'items',rows_json,
    'writable',coalesce(private._api_features(u)->>'vault.sync'='1',false));
END $$;

CREATE FUNCTION public.vault_put(p_epoch uuid, p_version bigint, p_items jsonb) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  u text := auth.uid(); v bigint; f jsonb; x jsonb; b jsonb; old_row public.vault_items;
  item_id uuid; n int; del boolean; writing boolean := false; total bigint; bytes bigint;
BEGIN
  SELECT version INTO v FROM public.vault_sync WHERE user_id=u AND epoch=p_epoch FOR UPDATE;
  IF NOT FOUND THEN RETURN '{"error":"disabled"}'; END IF;
  IF v IS DISTINCT FROM p_version THEN RETURN '{"error":"conflict"}'; END IF;
  IF jsonb_typeof(p_items) IS DISTINCT FROM 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 128 THEN
    RAISE EXCEPTION 'vault_batch';
  END IF;
  f := private._api_features(u);
  FOR x IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    item_id := (x->>'id')::uuid;
    del := (x->>'deleted')::boolean;
    b := x->'payload';
    SELECT * INTO old_row FROM public.vault_items WHERE user_id=u AND id=item_id;
    IF (x->>'base_rev')::bigint IS DISTINCT FROM coalesce(old_row.rev,0)
       OR (del AND (old_row.rev IS NULL OR old_row.deleted))
       OR (old_row.deleted AND x->'undelete' IS DISTINCT FROM 'true'::jsonb) THEN
      RAISE EXCEPTION 'vault_conflict';
    END IF;
    IF NOT del THEN writing := true; END IF;
    IF writing AND f->>'vault.sync' IS DISTINCT FROM '1' THEN RAISE EXCEPTION 'vault_not_entitled'; END IF;
    IF del IS NULL OR jsonb_typeof(b->'ct') IS DISTINCT FROM 'string'
      OR jsonb_typeof(b->'iv') IS DISTINCT FROM 'string'
      OR b - 'iv' - 'ct' <> '{}'::jsonb OR b->>'iv' !~ '^[a-zA-Z0-9+/]{16}$'
      OR b->>'ct' !~ '^[a-zA-Z0-9+/]+={0,2}$' THEN RAISE EXCEPTION 'vault_payload'; END IF;
    n := octet_length(decode(b->>'ct','base64'));
    IF n<272 OR (n-16)%256<>0 OR (del AND n>1040) THEN RAISE EXCEPTION 'vault_size'; END IF;
    INSERT INTO public.vault_items VALUES(u,item_id,coalesce(old_row.rev,0)+1,b,n,del,v+1)
    ON CONFLICT(user_id,id) DO UPDATE SET rev=excluded.rev,payload=excluded.payload,size=excluded.size,deleted=excluded.deleted,changed_at_version=v+1;
  END LOOP;
  IF writing THEN
    SELECT count(*),sum(size) INTO total,bytes FROM public.vault_items WHERE user_id=u AND NOT deleted;
    IF total>coalesce((f->>'vault.items.max')::bigint,0) OR bytes>coalesce((f->>'vault.bytes.max')::bigint,0)
      THEN RAISE EXCEPTION 'vault_quota'; END IF;
  END IF;
  UPDATE public.vault_sync SET version=v+1 WHERE user_id=u;
  RETURN jsonb_build_object('version',v+1);
END $$;

CREATE FUNCTION public.vault_clear(p_epoch uuid) RETURNS boolean LANGUAGE sql SECURITY DEFINER
SET search_path = pg_catalog AS $$
  WITH removed AS (DELETE FROM public.vault_sync WHERE user_id=auth.uid() AND epoch=p_epoch RETURNING 1)
  SELECT EXISTS(SELECT FROM removed)
$$;

REVOKE ALL ON FUNCTION private.guard_vault_key(), public.vault_enable(text), public.vault_pull(uuid,uuid,bigint),
  public.vault_put(uuid,bigint,jsonb), public.vault_clear(uuid) FROM PUBLIC,anon,authenticated;
GRANT EXECUTE ON FUNCTION public.vault_enable(text), public.vault_pull(uuid,uuid,bigint),
  public.vault_put(uuid,bigint,jsonb), public.vault_clear(uuid) TO authenticated;

UPDATE public.plans SET features=features || '{"vault.sync":1,"vault.items.max":5000,"vault.bytes.max":52428800}'::jsonb,
  updated_at=now() WHERE id IN ('plus_monthly','pro_quarterly','plus_yearly');

-- 两张表同时进入每日快照，按 user_id 随账号注销清除。
CREATE OR REPLACE FUNCTION public.fn_dump_all_tables()
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  -- 硬编码表清单（不含 storage/auth 等平台 schema），用 %I 格式化防注入
  v_tables text[] := ARRAY[
    'plans', 'bookmarks', 'categories', 'sibling_groups', 'custom_attributes',
    'data_history', 'deleted_item_graveyard', 'entitlements', 'usage_ledger',
    'orders', 'error_logs', 'link_check_history', 'feedback_messages',
    'public_category_shares', 'user_security', 'legacy_identity_map', 'audit_log',
    -- 20261201000007（审计 F-05）：后加的两张用户表
    'ai_trial_usage', 'user_quota_tz',
    -- 20261208000005（F-02 残余）：组分享 key 登记
    'group_share_keys', 'vault_sync', 'vault_items'
  ];
  v_table   text;
  v_rows    jsonb;
  v_tables_json jsonb := '{}'::jsonb;
BEGIN
  FOREACH v_table IN ARRAY v_tables LOOP
    -- 部分环境尚未应用独立的分享 key 迁移，不影响私密空间备份。
    IF v_table='group_share_keys' AND to_regclass('public.group_share_keys') IS NULL THEN CONTINUE; END IF;
    EXECUTE format('SELECT coalesce(jsonb_agg(x), ''[]''::jsonb) FROM public.%I x', v_table)
      INTO v_rows;
    v_tables_json := v_tables_json || jsonb_build_object(v_table, v_rows);
  END LOOP;

  RETURN jsonb_build_object(
    'version', 1,
    'exported_at', now(),
    'row_counts', (
      SELECT jsonb_object_agg(key, jsonb_array_length(value))
      FROM jsonb_each(v_tables_json)
    ),
    'tables', v_tables_json
  );
END;
$function$;

SELECT pg_notify('pgrst','reload schema');
COMMIT;
