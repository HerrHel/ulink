#!/usr/bin/env node
/**
 * restore-user-backup —— 只把一个用户的书签数据从每日备份里找回来，不动其他人（docs/USER_RESTORE.md）
 *
 *   node scripts/restore-user-backup.mjs --user <uid>                     # 预览（默认，最新备份，不改数据）
 *   node scripts/restore-user-backup.mjs --user <uid> --day 2026-12-25    # 指定备份日期
 *   node scripts/restore-user-backup.mjs --user <uid> --apply --yes       # 找回缺失和进了回收站的
 *   … --overwrite                                                        # 另把改过的条目换回备份版本
 *   … --from _userrestore_xxx --overwrite --apply --yes                  # 退回恢复前
 *
 * 只处理分类、书签、组、标签四张表；备份里当时就在回收站的不处理。从不删除任何一行。
 * 整个过程是一条 DO 语句（单事务），数据在库内从备份写回，不下载到本机。
 * 预览 = 真跑一遍再用异常回滚，所以数字与正式执行一致。
 */
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { resolve } from 'node:path'
import { homedir } from 'node:os'

const TCB = process.env.TCB_BIN || resolve(homedir(), '.workbuddy/binaries/node/cli-connector-packages/tcb')
const ENV_ID = process.env.VITE_CLOUDBASE_ENV_ID || 'ulink-d1g5srvjo54b1886a'

const args = process.argv.slice(2)
const value = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : null)
const fail = (msg) => { console.error(`✖ ${msg}`); process.exit(1) }

const uid = value('--user')
const day = value('--day')
const from = value('--from')
const overwrite = args.includes('--overwrite')
const apply = args.includes('--apply')
if (!uid || !/^[A-Za-z0-9_-]{1,64}$/.test(uid)) fail('用 --user <uid> 指定用户（字母、数字、- _）')
if (day !== null && !/^\d{4}-\d{2}-\d{2}$/.test(day || '')) fail('--day 格式为 2026-12-25')
if (from !== null && !/^_userrestore_[a-z0-9]+$/.test(from || '')) fail('--from 只接受恢复时打印的 _userrestore_* 表名')
if (apply && !args.includes('--yes')) fail('--apply 会改动该用户的线上数据，确认后加 --yes')

function run(sql) {
  const directJs = resolve(homedir(), '.workbuddy/binaries/node/cli-connector-packages/node_modules/@cloudbase/cli/bin/tcb')
  const exe = existsSync(directJs) ? process.execPath : 'bash'
  const argv = [existsSync(directJs) ? directJs : TCB, 'db', 'execute', '--json', '--sql', sql, '-e', ENV_ID]
  const NODE_OPTIONS = `${process.env.NODE_OPTIONS || ''} --dns-result-order=ipv4first`.trim()
  try {
    return { ok: true, out: execFileSync(exe, argv, { encoding: 'utf8', stdio: 'pipe', env: { ...process.env, NODE_OPTIONS, MSYS_NO_PATHCONV: '1' } }) }
  } catch (e) {
    return { ok: false, out: `${e.stdout || ''}${e.stderr || ''}` || String(e.message) }
  }
}

const source = from
  ? `SELECT payload FROM public.${from}`
  : `SELECT payload FROM public.db_backup ${day ? `WHERE day = '${day}'` : ''} ORDER BY day DESC LIMIT 1`

/** 恢复语句；commit=false 时在最后抛异常带回统计，整批回滚 */
const statement = (commit) => `DO $restore$
DECLARE
  u text := '${uid}';
  p jsonb; t text; r jsonb; cur jsonb; cols text; sets text;
  now_ms bigint := floor(extract(epoch FROM clock_timestamp()) * 1000);
  added int := 0; revived int := 0; differing int := 0; overwritten int := 0; relinked int := 0; n int;
  back jsonb := '{"categories":[],"custom_attributes":[],"bookmarks":[],"sibling_groups":[]}';
  skip text[] := ARRAY['user_id','updated_at','updated_at_num'];
BEGIN
  p := (${source});
  IF p IS NULL THEN RAISE EXCEPTION 'userrestore: 没找到备份'; END IF;
  FOREACH t IN ARRAY ARRAY['categories','custom_attributes','bookmarks','sibling_groups'] LOOP
    IF p #> ARRAY['tables', t] IS NULL THEN RAISE EXCEPTION 'userrestore: 备份缺表 %', t; END IF;
    FOR r IN SELECT x FROM jsonb_array_elements(p #> ARRAY['tables', t]) x
             WHERE x->>'user_id' = u AND x->>'deleted_at' IS NULL LOOP
      EXECUTE format('SELECT to_jsonb(c) FROM public.%I c WHERE user_id = $1 AND id = $2', t) INTO cur USING u, r->>'id';
      -- 找回来的组一律不公开；还在的组保持现在的公开状态。时间戳取现在，各设备才拉得到、防复活守卫才放行
      IF t = 'sibling_groups' THEN
        r := r || jsonb_build_object('is_public', coalesce(cur->>'deleted_at' IS NULL AND (cur->>'is_public')::boolean, false));
      END IF;
      r := r || jsonb_build_object('updated_at_num', greatest(now_ms, coalesce((cur->>'updated_at_num')::bigint, 0) + 1));
      SELECT string_agg(quote_ident(column_name), ','), string_agg(format('%1$I = s.%1$I', column_name), ',')
        INTO cols, sets FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = t AND r ? column_name AND column_name <> 'updated_at';
      IF cur IS NULL THEN
        DELETE FROM public.deleted_item_graveyard WHERE user_id = u AND table_name = t AND item_id = r->>'id';
        EXECUTE format('INSERT INTO public.%1$I (%2$s) SELECT %2$s FROM jsonb_populate_record(NULL::public.%1$I, $1)', t, cols) USING r;
        added := added + 1;
      ELSIF cur->>'deleted_at' IS NULL AND (SELECT bool_and(cur->k = r->k) FROM jsonb_object_keys(r - skip) k) THEN
        CONTINUE;
      ELSIF cur->>'deleted_at' IS NULL AND NOT ${overwrite} THEN
        differing := differing + 1;
        CONTINUE;
      ELSE
        EXECUTE format('UPDATE public.%1$I c SET %2$s FROM jsonb_populate_record(NULL::public.%1$I, $1) s WHERE c.user_id = $2 AND c.id = $3', t, sets)
          USING r, u, r->>'id';
        IF cur->>'deleted_at' IS NULL THEN overwritten := overwritten + 1; CONTINUE; END IF;
        revived := revived + 1;
      END IF;
      back := jsonb_set(back, ARRAY[t], (back->t) || jsonb_build_array(r->>'id'));
    END LOOP;
  END LOOP;

  -- 找回来的东西挂回原处；只动仍停在「删除造成的状态」上的行
  FOREACH t IN ARRAY ARRAY['bookmarks','sibling_groups'] LOOP
    EXECUTE format($q$UPDATE public.%I c SET category_id = x->>'category_id', updated_at_num = $3
      FROM jsonb_array_elements($1 #> ARRAY['tables', %L]) x
      WHERE c.user_id = $2 AND x->>'user_id' = $2 AND c.id = x->>'id' AND c.deleted_at IS NULL
        AND c.category_id = 'uncategorized' AND $4 ? (x->>'category_id')$q$, t, t) USING p, u, now_ms, back->'categories';
    GET DIAGNOSTICS n = ROW_COUNT; relinked := relinked + n;
  END LOOP;
  UPDATE public.bookmarks c SET parent_id = x->>'parent_id', updated_at_num = now_ms
    FROM jsonb_array_elements(p #> '{tables,bookmarks}') x
    WHERE c.user_id = u AND x->>'user_id' = u AND c.id = x->>'id' AND c.deleted_at IS NULL
      AND c.parent_id IS NULL AND (back->'bookmarks') ? (x->>'parent_id');
  GET DIAGNOSTICS n = ROW_COUNT; relinked := relinked + n;
  UPDATE public.sibling_groups c SET bookmark_ids = c.bookmark_ids || m.ids, updated_at_num = now_ms
    FROM (SELECT g.id, jsonb_agg(b.id) AS ids
          FROM jsonb_array_elements(p #> '{tables,sibling_groups}') x
          JOIN public.sibling_groups g ON g.user_id = u AND g.id = x->>'id' AND g.deleted_at IS NULL
          CROSS JOIN LATERAL jsonb_array_elements_text(x->'bookmark_ids') AS b(id)
          WHERE x->>'user_id' = u AND (back->'bookmarks') ? b.id AND NOT g.bookmark_ids ? b.id
          GROUP BY g.id) m
    WHERE c.user_id = u AND c.id = m.id;
  GET DIAGNOSTICS n = ROW_COUNT; relinked := relinked + n;
  UPDATE public.bookmarks c SET attributes = c.attributes || m.tags, updated_at_num = now_ms
    FROM (SELECT x->>'id' AS id, jsonb_object_agg(a.key, a.value) AS tags
          FROM jsonb_array_elements(p #> '{tables,bookmarks}') x
          CROSS JOIN LATERAL jsonb_each(x->'attributes') a
          WHERE x->>'user_id' = u AND (back->'custom_attributes') ? a.key
          GROUP BY 1) m
    WHERE c.user_id = u AND c.id = m.id AND c.deleted_at IS NULL AND NOT c.attributes @> m.tags;
  GET DIAGNOSTICS n = ROW_COUNT; relinked := relinked + n;
  ${commit ? '' : "RAISE EXCEPTION 'USERRESTORE added=% revived=% differing=% overwritten=% relinked=%', added, revived, differing, overwritten, relinked;"}
END
$restore$;`

const preview = run(statement(false))
const found = preview.out.match(/USERRESTORE added=(\d+) revived=(\d+) differing=(\d+) overwritten=(\d+) relinked=(\d+)/)
if (!found) fail(`预览失败，未改动任何数据：${preview.out.slice(-800)}`)
const [added, revived, differing, overwritten, relinked] = found.slice(1).map(Number)
console.log(`用户 ${uid}，来源 ${from || (day ? `${day} 的备份` : '最新备份')}：`)
console.log(`  补回已彻底删除的 ${added} 条，从回收站拿回 ${revived} 条，挂回原处 ${relinked} 处`)
console.log(overwrite ? `  换回备份版本 ${overwritten} 条` : `  另有 ${differing} 条与备份不同，未动（要换回备份版本加 --overwrite）`)

if (!apply) {
  console.log('以上为预览，数据未改动。执行加 --apply --yes')
} else if (!(added + revived + overwritten + relinked)) {
  console.log('没有需要恢复的内容')
} else {
  // 恢复前把该用户现有数据另存一份；表里是用户数据，锁死后任何客户端身份都读不到
  const keep = `_userrestore_${Date.now().toString(36)}`
  const rows = ['categories', 'custom_attributes', 'bookmarks', 'sibling_groups']
    .map((t) => `'${t}', (SELECT coalesce(jsonb_agg(x), '[]') FROM public.${t} x WHERE user_id = '${uid}')`).join(', ')
  const saved = run(`DO $keep$ BEGIN
    CREATE TABLE public.${keep} (payload jsonb NOT NULL);
    ALTER TABLE public.${keep} ENABLE ROW LEVEL SECURITY;
    REVOKE ALL ON public.${keep} FROM PUBLIC, anon, authenticated;
    INSERT INTO public.${keep} SELECT jsonb_build_object('tables', jsonb_build_object(${rows}));
  END $keep$;`)
  const check = run(`SELECT count(*) FROM public.${keep};`)
  if (!saved.ok || !check.ok || !check.out.includes('Rows')) fail(`恢复前的数据没能另存，未执行：${saved.out.slice(-600)}`)
  const done = run(statement(true))
  // 执行后再预览一次：没有剩余项才算成功（命令行工具失败时可能仍以 0 退出）
  const after = run(statement(false)).out.match(/USERRESTORE added=(\d+) revived=(\d+) differing=\d+ overwritten=(\d+)/)
  if (!after || after.slice(1).some((n) => n !== '0')) fail(`恢复没有完成（整批回滚或连接中断），请重新预览核对：${done.out.slice(-600)}`)
  console.log('✔ 恢复完成')
  console.log(`恢复前的数据存在 public.${keep}；退回：--user ${uid} --from ${keep} --overwrite --apply --yes（补回的条目不会被删掉）`)
  console.log(`确认无误后删掉它：DROP TABLE public.${keep};`)
}
