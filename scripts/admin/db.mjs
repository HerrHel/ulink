/**
 * 管理页的两种数据库连接，接口一致：run(sql) → 首行首列文本（无行返回 null）。
 * - cloud：直连腾讯云 API ExecutePGSql。不走 tcb CLI：CLI 登录失效时会反复弹授权页。
 * - demo：PGlite 内存库回放全部迁移 + 假数据，不联网。
 */
import https from 'node:https'
import { createHash, createHmac } from 'node:crypto'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'

const HOST = 'tcb.tencentcloudapi.com'
const ROOT = resolve(import.meta.dirname, '../..')

function loadCredential() {
  const { TENCENTCLOUD_SECRETID: envId, TENCENTCLOUD_SECRETKEY: envKey } = process.env
  if (envId && envKey) return { secretId: envId, secretKey: envKey }
  const file = resolve(homedir(), '.config/.cloudbase/auth.json')
  const c = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')).credential : null
  if (!c?.secretId || !c?.secretKey) {
    throw new Error(`没有找到腾讯云密钥：请检查 ${file}，或设置环境变量 TENCENTCLOUD_SECRETID / TENCENTCLOUD_SECRETKEY`)
  }
  return c
}

function loadEnvId() {
  const file = resolve(ROOT, '.env.local')
  const m = existsSync(file) && /^VITE_CLOUDBASE_ENV_ID\s*=\s*["']?([\w-]+)/m.exec(readFileSync(file, 'utf8'))
  const v = process.env.VITE_CLOUDBASE_ENV_ID || (m && m[1])
  if (!v) throw new Error('缺少环境 ID：请在 .env.local 配置 VITE_CLOUDBASE_ENV_ID')
  return v
}

const sha = (s) => createHash('sha256').update(s).digest('hex')
const hmac = (k, s) => createHmac('sha256', k).update(s).digest()

export function openCloud() {
  const { secretId, secretKey } = loadCredential()
  const envId = loadEnvId()
  // 本机到腾讯云 API 的 TLS 握手常断，连上后复用长连接就很稳
  const agent = new https.Agent({ keepAlive: true, maxSockets: 2 })

  const request = (sql) => new Promise((ok, fail) => {
    const body = JSON.stringify({ EnvId: envId, Sql: sql })
    const ts = Math.floor(Date.now() / 1000)
    const date = new Date(ts * 1000).toISOString().slice(0, 10)
    const scope = `${date}/tcb/tc3_request`
    const type = 'application/json'
    const canonical = `POST\n/\n\ncontent-type:${type}\nhost:${HOST}\n\ncontent-type;host\n${sha(body)}`
    const key = hmac(hmac(hmac('TC3' + secretKey, date), 'tcb'), 'tc3_request')
    const signature = createHmac('sha256', key)
      .update(`TC3-HMAC-SHA256\n${ts}\n${scope}\n${sha(canonical)}`).digest('hex')
    const req = https.request({
      host: HOST, method: 'POST', agent, timeout: 8000,
      headers: {
        'Content-Type': type, 'Content-Length': Buffer.byteLength(body),
        'X-TC-Action': 'ExecutePGSql', 'X-TC-Version': '2018-06-08',
        'X-TC-Timestamp': String(ts), 'X-TC-Region': 'ap-shanghai',
        Authorization: `TC3-HMAC-SHA256 Credential=${secretId}/${scope}, SignedHeaders=content-type;host, Signature=${signature}`,
      },
    }, (res) => {
      const chunks = []
      res.on('data', (c) => chunks.push(c))
      res.on('error', fail)
      res.on('end', () => {
        try { ok(JSON.parse(Buffer.concat(chunks).toString('utf8')).Response) } catch (e) { fail(e) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('连接超时')))
    req.on('error', fail)
    req.end(body)
  })

  return {
    mode: 'cloud',
    label: envId,
    /** 网络错误自动重试：读操作无副作用，写操作按 opId 去重，重发都安全 */
    async run(sql) {
      let last
      for (let i = 0; i < 8; i++) {
        let r
        try { r = await request(sql) } catch (e) { last = e; continue }
        if (r.Error) throw Object.assign(new Error(r.Error.Message), { code: r.Error.Code })
        const row = r.Rows?.[0]
        return row === undefined ? null : JSON.parse(row)[0]
      }
      throw Object.assign(new Error(`连不上腾讯云：${last?.message}`), { code: 'NETWORK' })
    },
    close: () => agent.destroy(),
  }
}

export async function openDemo() {
  const { PGlite } = await import('@electric-sql/pglite')
  const db = new PGlite()
  const dir = resolve(ROOT, 'cloudbase/migrations')
  await db.exec(readFileSync(resolve(ROOT, 'cloudbase/tests/cloudbase-stub.sql'), 'utf8'))
  for (const f of readdirSync(dir).filter((x) => x.endsWith('.sql')).sort()) {
    await db.exec(readFileSync(resolve(dir, f), 'utf8'))
  }
  await db.exec(`
    INSERT INTO auth.users (sub, email, created_at)
      SELECT '10000' || i, 'user' || i || '@example.test', now() - make_interval(days => i * 2) FROM generate_series(1, 60) i;
    INSERT INTO entitlements (user_id, plan_id, source, expires_at) VALUES
      ('100001','plus_yearly','order', now() + interval '200 days'), ('100002','plus_monthly','order', now() + interval '3 days'),
      ('100003','plus_monthly','redeem', now() - interval '9 days');
    INSERT INTO private.internal_accounts (uid) VALUES ('100002');
    INSERT INTO private.closed_accounts (uid_hash) VALUES (private.uid_hash('100006'));
    INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, paid_at) VALUES
      ('demo-order-1','100001','plus_yearly',10800,'wechat','paid','k1', now()),
      ('demo-order-2','100002','plus_monthly',1500,'alipay','paid','k2', now()),
      ('demo-order-3','100004','plus_monthly',1500,'wechat','pending','k3', NULL),
      ('demo-code-1','unassigned','plus_monthly',0,'redeem','pending','SECRETCODE', NULL);
    -- 异常收款演示：已注销账号付款、永久会员多付
    INSERT INTO orders (id, user_id, plan_id, amount_cents, channel, status, idempotency_key, paid_at, raw_callback) VALUES
      ('demo-order-4','deleted:demo','plus_monthly',1500,'wechat','failed','k4', NULL, jsonb_build_object('unfulfilled', jsonb_build_object('reason','user_gone','channel_order_id','DEMO-T4','paid_cents',1500,'at',now()))),
      ('demo-order-5','100005','plus_yearly',10800,'alipay','paid','k5', now(), jsonb_build_object('unfulfilled', jsonb_build_object('reason','already_permanent','channel_order_id','DEMO-T5','paid_cents',10800,'at',now())));
    INSERT INTO private.funnel_daily SELECT (now() AT TIME ZONE 'Asia/Shanghai')::date - d, e, n FROM generate_series(0, 20) d,
      (VALUES ('visit', 40), ('first_save', 9), ('login_prompt', 6), ('auth_open', 4), ('purchase_open', 2),
      ('organize_plan', 5), ('organize_apply', 3), ('enrich_plan', 4), ('enrich_apply', 3), ('enrich_undo', 1),
      ('import_file', 3), ('import_nested', 2), ('import_nested_tags', 1)) v(e, n);
    INSERT INTO private.active_days (user_id, day)
      SELECT '10000' || i, (now() AT TIME ZONE 'Asia/Shanghai')::date - d FROM generate_series(1, 9) i, generate_series(0, 24) d
       WHERE d <= i * 2 AND d % i = 0;
    UPDATE private.active_days SET seen_at = now() - interval '25 minutes' WHERE day = (now() AT TIME ZONE 'Asia/Shanghai')::date AND user_id <> '100002';
    INSERT INTO usage_ledger (user_id, metric, amount, period, kind) VALUES ('100001','ai.tokens.monthly',52340,'demo','settle');
    INSERT INTO usage_ledger (user_id, metric, amount, period, kind) SELECT '100001','ai.chars',3000,'demo' || i,'reserve' FROM generate_series(1, 5) i;
    CREATE TABLE IF NOT EXISTS auth.token (user_id text, user_agent text, created_at timestamptz DEFAULT now());
    INSERT INTO auth.token (user_id, user_agent, created_at) VALUES
      ('100001', 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36 Edg/159.0.0.0', now() - interval '26 hours'),
      ('100001', 'Mozilla/5.0 (Linux; U; Android 16; zh-CN; X Build/A) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/144.0 Quark/10.23 Mobile Safari/537.36', now() - interval '3 hours');
    INSERT INTO feedback_messages (id, message, created_at, app_version) VALUES
      ('00000000-0000-4000-8000-000000000001', '手机上长按分组没有反应，换了浏览器也一样', now() - interval '3 days', '1.1.3'),
      ('00000000-0000-4000-8000-000000000002', '能不能按最近打开排序？', now() - interval '5 hours', '1.1.3');
    INSERT INTO private.feedback_threads (feedback_id, user_id, reply, replied_at, read_at) VALUES
      ('00000000-0000-4000-8000-000000000001', '100003', '已经修好了，刷新页面就能用。谢谢你告诉我们。', now() - interval '2 days', now() - interval '1 day'),
      ('00000000-0000-4000-8000-000000000002', '100004', NULL, NULL, NULL);
    INSERT INTO private.feedback_images (feedback_id, n, user_id, mime, data)
      SELECT '00000000-0000-4000-8000-000000000001', n, '100003', 'image/png', decode('${readFileSync(resolve(ROOT, 'public/pwa-192.png')).toString('base64')}', 'base64') FROM generate_series(1, 2) n;
    INSERT INTO feedback_messages (message, contact, app_version) VALUES ('<img src=x onerror=alert(1)> 希望支持批量改标签', 'user2@example.test', '1.1.3');
    -- 诊断演示：user1 大量存入后几乎删光，user2 彻底删光，user3 正常
    INSERT INTO bookmarks (id, user_id, title, url, notes, attributes, created_at, updated_at, deleted_at)
      SELECT 'd1-' || i, '100001', '示例', 'https://example.test/' || i, '', '{}', now() - interval '26 hours', now() - interval '26 hours',
             CASE WHEN i > 12 THEN now() - interval '25 hours' END FROM generate_series(1, 640) i;
    INSERT INTO bookmarks (id, user_id, title, url, notes, attributes, created_at, updated_at)
      SELECT 'd3-' || i, '100003', '示例', 'https://example.test/' || i, CASE WHEN i % 4 > 0 THEN '备注' ELSE '' END,
             CASE WHEN i % 3 > 0 THEN '{"a":true}' ELSE '{}' END::jsonb, now() - interval '5 days', now() - make_interval(hours => i % 40) FROM generate_series(1, 120) i;
    -- user3 改动演示：AI 整理 30 条，另有 5 条内容没变的重复同步
    INSERT INTO data_history (user_id, item_id, item_type, data, created_at)
      SELECT '100003', 'd3-' || i, 'bookmark', CASE WHEN v = 0 OR i > 30 THEN '{"categoryId":"a","notes":""}'
               WHEN i % 3 = 0 THEN '{"categoryId":"b","notes":""}' ELSE '{"categoryId":"b","notes":"备注"}' END::jsonb,
             CASE WHEN v = 0 THEN now() - interval '5 days' ELSE now() - interval '2 hours' END FROM generate_series(1, 35) i, generate_series(0, 1) v;
    INSERT INTO usage_ledger (user_id, metric, amount, period, kind, created_at) VALUES ('100003','ai.chars',3000,'demo','reserve', now() - interval '125 minutes');
    INSERT INTO deleted_item_graveyard (user_id, table_name, item_id, deleted_at)
      SELECT '100002', 'bookmarks', 'd2-' || i, now() - interval '3 hours' FROM generate_series(1, 12) i;
    INSERT INTO ai_trial_usage (user_id, used, limit_floor) VALUES ('100003', 30, 30), ('100004', 10, 0);
    INSERT INTO private.ai_turn_charges (uid, turn_id, tier, created_at) VALUES ('100001', 'demo-turn', 'trial', now() - interval '3 minutes'), ('100001', 'demo-turn', 'trial', now() - interval '2 minutes');
    INSERT INTO error_logs (user_id, message, component, created_at) VALUES ('100001', 'TypeError: Cannot read properties of undefined (reading ''length'') at importBookmarks', 'import', now() - interval '26 hours');
    INSERT INTO error_logs (message, component) VALUES ('TypeError: x is undefined','editor'), ('TypeError: x is undefined','editor');`)
  return {
    mode: 'demo',
    label: '演示数据',
    async run(sql) {
      const r = await db.query(sql)
      const row = r.rows[0]
      return row ? Object.values(row)[0] : null
    },
    close: () => db.close(),
  }
}
