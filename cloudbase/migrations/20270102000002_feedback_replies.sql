-- 反馈站内回信（2027-01-02）
--
-- 登录用户提交反馈时记下是哪个账号提的，管理员在后台写回信，用户在站内「消息」里看到。
-- 只能由管理员回一封（可修改），用户不能在这里回复；没登录提交的反馈没有记录，仍靠联系方式。
-- 不进每日备份：丢了不影响用户数据，也避免注销后还留在备份里。反馈原文照旧随 feedback_messages 备份。
-- 注销时随 purge_user_data 删除，见 20270102000003。口径写在隐私政策 1.2 / 5.2，改动须同步。
-- ⚠️ 先发布带新版隐私政策的站点，再执行本迁移。
BEGIN;

-- 不设外键：恢复备份时要整表重写 feedback_messages，外键会挡住或连带清空这里
CREATE TABLE IF NOT EXISTS private.feedback_threads (
  feedback_id uuid PRIMARY KEY,
  user_id     text NOT NULL,
  reply       text CHECK (length(reply) BETWEEN 1 AND 1000),
  replied_at  timestamptz,
  read_at     timestamptz
);
CREATE INDEX IF NOT EXISTS idx_feedback_threads_user ON private.feedback_threads (user_id, replied_at DESC);
REVOKE ALL ON private.feedback_threads FROM PUBLIC, anon, authenticated;

-- 反馈截图：只有登录用户能附，每条最多 3 张、每张 300KB 以内。存在库里而不是图片桶：那个桶是公开链接。
-- 不进每日备份；90 天后由 cleanup_expired_data 删除（20270102000004）
CREATE TABLE IF NOT EXISTS private.feedback_images (
  feedback_id uuid NOT NULL,
  n           smallint NOT NULL CHECK (n BETWEEN 1 AND 3),
  user_id     text NOT NULL,
  mime        text NOT NULL CHECK (mime IN ('image/webp', 'image/jpeg', 'image/png')),
  data        bytea NOT NULL CHECK (length(data) BETWEEN 1 AND 307200),
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (feedback_id, n)
);
CREATE INDEX IF NOT EXISTS idx_feedback_images_created ON private.feedback_images (created_at);
REVOKE ALL ON private.feedback_images FROM PUBLIC, anon, authenticated;

-- send-feedback 验过登录令牌后调用。被限制的账号也可以：反馈是申诉的途径，这里不查封禁
CREATE OR REPLACE FUNCTION public.link_feedback(p_id uuid, p_uid text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private AS $$
BEGIN
  IF coalesce(p_uid, '') = '' OR NOT EXISTS (SELECT 1 FROM feedback_messages WHERE id = p_id) THEN RETURN false; END IF;
  -- 与 purge_user_data 的独占锁配对：注销进行中就等它提交，再按已注销拒绝
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('account:' || p_uid, 0));
  IF EXISTS (SELECT 1 FROM private.closed_accounts WHERE uid_hash = private.uid_hash(p_uid)) THEN RETURN false; END IF;
  INSERT INTO private.feedback_threads (feedback_id, user_id) VALUES (p_id, p_uid) ON CONFLICT DO NOTHING;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.link_feedback(uuid, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.link_feedback(uuid, text) TO service_role;

-- 只认已登记账号的反馈。每个账号每天 15 张、全站每天 300 张封顶，防止被灌满
CREATE OR REPLACE FUNCTION public.add_feedback_image(p_id uuid, p_n integer, p_mime text, p_data text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private AS $$
DECLARE v_uid text;
BEGIN
  SELECT user_id INTO v_uid FROM private.feedback_threads WHERE feedback_id = p_id;
  IF v_uid IS NULL THEN RETURN false; END IF;
  PERFORM pg_advisory_xact_lock_shared(hashtextextended('account:' || v_uid, 0));
  PERFORM pg_advisory_xact_lock(hashtext('feedback-images'));
  -- 等锁期间可能刚注销，登记已被删
  IF NOT EXISTS (SELECT 1 FROM private.feedback_threads WHERE feedback_id = p_id)
     OR (SELECT count(*) >= 300 OR count(*) FILTER (WHERE user_id = v_uid) >= 15
           FROM private.feedback_images WHERE created_at > now() - interval '1 day') THEN RETURN false; END IF;
  INSERT INTO private.feedback_images (feedback_id, n, user_id, mime, data)
  VALUES (p_id, p_n, v_uid, p_mime, decode(p_data, 'base64')) ON CONFLICT DO NOTHING;
  RETURN true;
END $$;
REVOKE ALL ON FUNCTION public.add_feedback_image(uuid, integer, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.add_feedback_image(uuid, integer, text, text) TO service_role;

-- 后台看一张截图；encode 每 76 字符换行，去掉才能拼进 data: 地址
CREATE OR REPLACE FUNCTION public.admin_feedback_image(p_id uuid, p_n integer)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private AS $$
  SELECT jsonb_build_object('mime', mime, 'data', translate(encode(data, 'base64'), E'\n', ''))
    FROM private.feedback_images WHERE feedback_id = p_id AND n = p_n
$$;
REVOKE ALL ON FUNCTION public.admin_feedback_image(uuid, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_feedback_image(uuid, integer) TO service_role;

-- 本人收到的回信，最近 50 封
CREATE OR REPLACE FUNCTION public.my_feedback_replies()
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.replied_at DESC), '[]'::jsonb) FROM (
    SELECT r.feedback_id AS id, m.message, m.created_at AS sent_at, r.reply, r.replied_at, r.read_at IS NULL AS unread
      FROM private.feedback_threads r JOIN public.feedback_messages m ON m.id = r.feedback_id
     WHERE r.user_id = auth.uid() AND r.replied_at IS NOT NULL
     ORDER BY r.replied_at DESC LIMIT 50) t
$$;
REVOKE ALL ON FUNCTION public.my_feedback_replies() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.my_feedback_replies() TO authenticated;

-- 只标记看过的那几封：打开窗口期间新到的、或之后改过的回信仍算未读
CREATE OR REPLACE FUNCTION public.mark_my_replies_read(p_ids uuid[], p_until timestamptz)
RETURNS void LANGUAGE sql SECURITY DEFINER SET search_path = public, private AS $$
  UPDATE private.feedback_threads SET read_at = now()
   WHERE user_id = auth.uid() AND feedback_id = ANY (p_ids) AND read_at IS NULL AND replied_at <= p_until
$$;
REVOKE ALL ON FUNCTION public.mark_my_replies_read(uuid[], timestamptz) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.mark_my_replies_read(uuid[], timestamptz) TO authenticated;

-- 后台列表：比 admin_read 的 feedback 多出能不能站内回信、回了什么、对方看没看
CREATE OR REPLACE FUNCTION public.admin_feedback(p_offset integer DEFAULT 0)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, private AS $$
  SELECT coalesce(jsonb_agg(to_jsonb(t) ORDER BY t.created_at DESC, t.id), '[]'::jsonb) FROM (
    SELECT m.id, m.created_at, m.message, m.contact, m.app_version, m.mail_sent,
           r.user_id AS uid, u.email, r.reply, r.replied_at, r.read_at,
           ARRAY(SELECT i.n FROM private.feedback_images i WHERE i.feedback_id = m.id ORDER BY i.n) AS images
      FROM public.feedback_messages m
      LEFT JOIN private.feedback_threads r ON r.feedback_id = m.id
      LEFT JOIN auth.users u ON u.sub = r.user_id
     ORDER BY m.created_at DESC, m.id LIMIT 51 OFFSET greatest(0, least(coalesce(p_offset, 0), 1000000))) t
$$;
REVOKE ALL ON FUNCTION public.admin_feedback(integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_feedback(integer) TO service_role;

-- 写回信 / 改回信（改后对方重新看到未读）。与 admin_write 共用锁、去重与每日 30 次上限；正文不进审计
CREATE OR REPLACE FUNCTION public.admin_reply_feedback(p_actor text, p_op_id text, p_id uuid, p_reply text, p_via text DEFAULT 'online')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public, private AS $$
DECLARE
  v_done  jsonb;
  v_uid   text;
  v_reply text := btrim(coalesce(p_reply, ''), E' \t\r\n');
BEGIN
  IF length(coalesce(p_op_id, '')) < 16 OR length(coalesce(p_actor, '')) = 0 OR p_via NOT IN ('online', 'local')
     OR length(v_reply) NOT BETWEEN 1 AND 1000 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'bad_args');
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('admin-write'));
  v_done := admin_op_result(p_op_id);
  IF v_done IS NOT NULL THEN RETURN v_done; END IF;
  IF p_via = 'online' AND (SELECT count(*) FROM audit_log WHERE created_at > now() - interval '1 day'
        AND action LIKE 'admin\_%' AND detail->>'via' = 'online') >= 30 THEN
    RETURN jsonb_build_object('ok', false, 'reason', 'daily_limit');
  END IF;
  UPDATE private.feedback_threads SET reply = v_reply, replied_at = now(), read_at = NULL
   WHERE feedback_id = p_id RETURNING user_id INTO v_uid;
  IF NOT FOUND THEN RETURN jsonb_build_object('ok', false, 'reason', 'feedback_no_account'); END IF;
  PERFORM fn_audit_write('admin_reply', v_uid, 'feedback', p_id::text, NULL,
    jsonb_build_object('note', '回复反馈', 'op_id', p_op_id, 'via', p_via));
  RETURN admin_op_result(p_op_id);
END $$;
REVOKE ALL ON FUNCTION public.admin_reply_feedback(text, text, uuid, text, text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.admin_reply_feedback(text, text, uuid, text, text) TO service_role;

SELECT pg_notify('pgrst', 'reload schema');
COMMIT;
