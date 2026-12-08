-- 组分享 id 与组 id 解耦（2026-12-08，docs/DB_AUDIT_20261201.md F-02 残余根治）
--
-- 背景：027 之后 sibling_groups.id 只在账号内唯一，分享链接 /s/<gid> 却按 gid 全库定位。
-- 20261201000003 的 guard_public_gid 维持「同 gid 至多一个公开行」，挡住了跨租户劫持，但留下两条尾巴：
--   ① 原主人取消公开后 gid 立即释放，另一个持有同 id 组的账号公开它，旧链接就指向新主人的内容；
--   ② 种子组「上手指南」全库固定 id sg_welcome，第二个想分享它的用户被静默拒绝（分享失败）。
--
-- 本文件引入永久登记表 public.group_share_keys（分享 key → 账号 + 组），链接里的段不再是组 id 而是 key：
--   - 平滑迁移：存量公开组按 key = gid 回填（guard 已保证 gid 唯一），旧链接 /s/<gid> 原样可用；
--   - 新公开：组 id 合法且未被任何人登记过 → 仍用 gid 作 key（绝大多数组链接形态不变）；
--     已被别人占用（sg_welcome、或被人抢注了的 id）→ 发一个带随机后缀的新 key；
--   - 登记永久有效：取消公开不释放 key，重新公开仍拿回同一个 key；注销只抹归属（墓碑），key 永不复用；
--   - 所有按链接段取数的函数（get_public_group / _verified / get_share_secret / record_share_fork /
--     get_my_share_stats）改为「key → (user_id, group_id) → 该行仍公开且未删」；
--   - guard_public_gid 不再把后来者改回不公开（冲突已不存在），改为负责登记 key、在 user_id 迁移时带走 key；
--     20261201000006 追加的封禁检查（F-04）原样保留；
--   - 前端经 get_my_group_share_keys() 取本人各组的 key 拼链接（ShareModal / 设置面板 / shareGroup）。
-- 拆为四个文件（tcb db execute 单批 ≤ 10KB），按序执行，每一步上线后的中间态都自洽：
--   000005 建表 + 存量回填 + 过渡期触发器（登记 key，同时保留旧的撞号拦截）
--   000006 取数函数改走登记表
--   000007 最终版触发器（放开撞号）+ 统计 / fork 归属 + get_my_group_share_keys
--   000008 备份覆盖 + 注销墓碑
-- 幂等：IF NOT EXISTS / CREATE OR REPLACE / ON CONFLICT DO NOTHING。

BEGIN;

-- ── 1. 登记表 ──
CREATE TABLE IF NOT EXISTS public.group_share_keys (
  share_key  text PRIMARY KEY CHECK (share_key ~ '^[A-Za-z0-9_-]{2,64}$'),
  user_id    text,          -- NULL = 账号已注销：行作墓碑保留，key 永不复用
  group_id   text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT group_share_keys_owner_uniq UNIQUE (user_id, group_id),
  CONSTRAINT group_share_keys_owner_pair CHECK ((user_id IS NULL) = (group_id IS NULL))
);

ALTER TABLE public.group_share_keys ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.group_share_keys FORCE ROW LEVEL SECURITY;
-- 无任何策略、对 API 角色零授权：只经定义者函数读写
REVOKE ALL ON public.group_share_keys FROM PUBLIC, anon, authenticated;

COMMENT ON TABLE public.group_share_keys IS
  '组分享链接 /s/<share_key> 的永久登记（20261208000005，F-02 残余）：key 一经登记永不释放；注销后 user_id/group_id 置 NULL 作墓碑。';

-- ── 2. 为 (uid, gid) 取得 / 登记分享 key ──
CREATE OR REPLACE FUNCTION public._group_share_key_ensure(p_uid text, p_gid text)
 RETURNS text
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
DECLARE
  v_key  text;
  v_base text;
  v_try  integer := 0;
BEGIN
  IF p_uid IS NULL OR p_gid IS NULL OR length(p_uid) = 0 OR length(p_gid) = 0 THEN
    RETURN NULL;
  END IF;

  SELECT share_key INTO v_key FROM public.group_share_keys WHERE user_id = p_uid AND group_id = p_gid;
  IF FOUND THEN RETURN v_key; END IF;

  -- 首选：组 id 本身（链接形态与旧版一致）
  IF p_gid ~ '^[A-Za-z0-9_-]{2,64}$' THEN
    INSERT INTO public.group_share_keys (share_key, user_id, group_id)
    VALUES (p_gid, p_uid, p_gid)
    ON CONFLICT DO NOTHING;
    -- 两种冲突都可能：key 已被他人占用（换后缀），或本人并发登记（下面重读即得）
    SELECT share_key INTO v_key FROM public.group_share_keys WHERE user_id = p_uid AND group_id = p_gid;
    IF FOUND THEN RETURN v_key; END IF;
  END IF;

  -- 备选：<净化后的组 id 前缀>-<10 位随机>，最长 51 字符，满足链接段正则
  v_base := left(regexp_replace(p_gid, '[^A-Za-z0-9_-]', '', 'g'), 40);
  IF length(v_base) < 1 THEN v_base := 'g'; END IF;
  LOOP
    v_try := v_try + 1;
    INSERT INTO public.group_share_keys (share_key, user_id, group_id)
    VALUES (v_base || '-' || substr(md5(random()::text || clock_timestamp()::text || v_try::text), 1, 10),
            p_uid, p_gid)
    ON CONFLICT DO NOTHING;
    SELECT share_key INTO v_key FROM public.group_share_keys WHERE user_id = p_uid AND group_id = p_gid;
    IF FOUND THEN RETURN v_key; END IF;
    IF v_try >= 8 THEN
      RAISE EXCEPTION 'group_share_key_exhausted' USING ERRCODE = 'P0001';
    END IF;
  END LOOP;
END;
$function$;

REVOKE ALL ON FUNCTION public._group_share_key_ensure(text, text) FROM PUBLIC, anon, authenticated;

-- ── 3. 存量回填：现有公开组 key = gid（按 guard 的保留口径，最早者优先） ──
SELECT public._group_share_key_ensure(sg.user_id, sg.id)
  FROM (
    SELECT user_id, id FROM public.sibling_groups
     WHERE is_public = true AND deleted_at IS NULL
     ORDER BY created_at ASC NULLS LAST, user_id ASC
  ) sg;

-- ── 4. 过渡期触发器：登记 key 的同时**保留**旧的「同 gid 至多一个公开行」不变量 ──
-- 本文件上线到 000006（取数切登记表）之间，取数函数仍按 gid 全库定位，不变量必须继续成立；
-- 000007 再换成最终版（去掉撞号拦截）。
CREATE OR REPLACE FUNCTION public.guard_public_gid()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
BEGIN
  -- 行被搬到另一个账号名下（claim_legacy_identity）：key 随行走，链接不断
  IF TG_OP = 'UPDATE' AND OLD.user_id IS DISTINCT FROM NEW.user_id THEN
    IF EXISTS (SELECT 1 FROM public.group_share_keys WHERE user_id = NEW.user_id AND group_id = OLD.id) THEN
      -- 新账号名下已有同组 id 的 key：旧 key 作墓碑，不再解析到任何人
      UPDATE public.group_share_keys SET user_id = NULL, group_id = NULL
       WHERE user_id = OLD.user_id AND group_id = OLD.id;
    ELSE
      UPDATE public.group_share_keys SET user_id = NEW.user_id
       WHERE user_id = OLD.user_id AND group_id = OLD.id;
    END IF;
  END IF;

  -- 变成公开（新建即公开、false→true、从回收站恢复、改 id）：确保有 key。
  IF NEW.is_public IS TRUE AND NEW.deleted_at IS NULL AND (
       TG_OP = 'INSERT'
       OR OLD.is_public IS NOT TRUE
       OR OLD.deleted_at IS NOT NULL
       OR OLD.id IS DISTINCT FROM NEW.id
       OR OLD.user_id IS DISTINCT FROM NEW.user_id
     ) THEN
    -- 被封账号不得开启公开分享（20261201000006，审计 F-04；逐字保留：静默改回 false，不打断批量同步）
    IF EXISTS (
      SELECT 1 FROM public.user_security s
       WHERE s.user_id = NEW.user_id AND s.banned_until IS NOT NULL AND s.banned_until > now()
    ) THEN
      NEW.is_public := false;
      RETURN NEW;
    END IF;
    -- 过渡期保留（20261201000003）：同 gid 已被他人公开 → 静默改回不公开
    PERFORM pg_advisory_xact_lock(hashtext('public-gid:' || NEW.id));
    IF EXISTS (
      SELECT 1 FROM public.sibling_groups o
       WHERE o.id = NEW.id AND o.user_id IS DISTINCT FROM NEW.user_id
         AND o.is_public = true AND o.deleted_at IS NULL
         -- 改 user_id（旧身份认领）时，被更新的这一行在 BEFORE 阶段仍以旧 user_id 存在，不能算「他人」
         AND NOT (TG_OP = 'UPDATE' AND o.user_id = OLD.user_id AND o.id = OLD.id)
    ) THEN
      NEW.is_public := false;
      RETURN NEW;
    END IF;
    PERFORM public._group_share_key_ensure(NEW.user_id, NEW.id);
  END IF;
  RETURN NEW;
END;
$function$;

REVOKE ALL ON FUNCTION public.guard_public_gid() FROM PUBLIC, anon, authenticated;

DROP TRIGGER IF EXISTS trg_sibling_groups_public_gid_guard ON public.sibling_groups;
CREATE TRIGGER trg_sibling_groups_public_gid_guard
  BEFORE INSERT OR UPDATE OF is_public, deleted_at, id, user_id ON public.sibling_groups
  FOR EACH ROW EXECUTE FUNCTION public.guard_public_gid();

COMMIT;
