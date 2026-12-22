// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/admin-core.ts 生成，请勿手改
"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);

// cloudbase/_shared/admin-core.ts
var admin_core_exports = {};
__export(admin_core_exports, {
  TTL_SEC: () => TTL_SEC,
  base32Decode: () => base32Decode,
  createAdminHandler: () => createAdminHandler,
  createGatewayAuth: () => createGatewayAuth,
  matchTotp: () => matchTotp,
  readAdminConfig: () => readAdminConfig,
  seal: () => seal,
  totpAt: () => totpAt,
  unseal: () => unseal,
  verifyCbToken: () => verifyCbToken
});
module.exports = __toCommonJS(admin_core_exports);
var import_node_crypto2 = require("node:crypto");

// cloudbase/_shared/cb-auth.ts
var import_node_crypto = require("node:crypto");
function extractBearer(headerValue) {
  if (!headerValue || typeof headerValue !== "string") return null;
  const m = /^\s*Bearer\s+(\S+)\s*$/i.exec(headerValue);
  return m ? m[1] : null;
}
function parseJwt(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  let header;
  let payload;
  try {
    header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!header || typeof header !== "object" || Array.isArray(header)) return null;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const signature = parts[2] ? Buffer.from(parts[2], "base64url") : Buffer.alloc(0);
  return {
    header,
    payload,
    signingInput: `${parts[0]}.${parts[1]}`,
    signature
  };
}
function verifyJwtWithJwks(token, jwks, opts = {}) {
  const now = opts.now ?? Date.now();
  const tol = (opts.clockToleranceSec ?? 60) * 1e3;
  const parsed = parseJwt(token);
  if (!parsed) return { ok: false, reason: "malformed" };
  if (parsed.header.alg !== "RS256") {
    return { ok: false, reason: "bad_alg", detail: String(parsed.header.alg ?? "none") };
  }
  const exp = parsed.payload.exp;
  if (typeof exp !== "number" || !Number.isFinite(exp)) {
    return { ok: false, reason: "rejected", detail: "missing or invalid exp" };
  }
  if (exp * 1e3 + tol < now) {
    return { ok: false, reason: "expired" };
  }
  const nbf = parsed.payload.nbf;
  if (nbf !== void 0) {
    if (typeof nbf !== "number" || !Number.isFinite(nbf)) {
      return { ok: false, reason: "rejected", detail: "invalid nbf" };
    }
    if (nbf * 1e3 - tol > now) {
      return { ok: false, reason: "rejected", detail: "nbf in future" };
    }
  }
  const kid = typeof parsed.header.kid === "string" ? parsed.header.kid : "";
  const jwk = kid ? jwks.find((k) => k.kid === kid) : (
    // 无 kid 时，仅当公钥集只有一把时才敢用（避免多密钥下猜错）
    jwks.length === 1 ? jwks[0] : void 0
  );
  if (!jwk) return { ok: false, reason: "unknown_kid", detail: kid || "(no kid)" };
  let verified = false;
  try {
    const key = (0, import_node_crypto.createPublicKey)({ key: { kty: "RSA", n: jwk.n, e: jwk.e }, format: "jwk" });
    const verifier = (0, import_node_crypto.createVerify)("RSA-SHA256");
    verifier.update(parsed.signingInput);
    verifier.end();
    verified = verifier.verify(key, parsed.signature);
  } catch (e) {
    return { ok: false, reason: "bad_signature", detail: e.message };
  }
  if (!verified) return { ok: false, reason: "bad_signature" };
  if (opts.envId) {
    const expectedIss = `https://${opts.envId}.api.tcloudbasegateway.com`;
    if (parsed.payload.iss !== expectedIss) {
      return { ok: false, reason: "rejected", detail: "iss mismatch" };
    }
    const aud = parsed.payload.aud;
    const audiences = Array.isArray(aud) ? aud : [aud];
    if (!audiences.includes(opts.envId)) {
      return { ok: false, reason: "rejected", detail: "aud mismatch" };
    }
  }
  const sub = parsed.payload.sub;
  if (typeof sub !== "string" || sub.trim() === "") {
    return { ok: false, reason: "no_sub" };
  }
  return { ok: true, uid: sub.trim(), claims: parsed.payload, mode: "offline" };
}
var JWKS_CACHE = /* @__PURE__ */ new Map();
var JWKS_TTL_MS = 60 * 60 * 1e3;
var JWKS_FORCE_MIN_INTERVAL_MS = 60 * 1e3;
var JWKS_LAST_FORCED = /* @__PURE__ */ new Map();
var AUTH_FETCH_TIMEOUT_MS = 5e3;
var DEFINITIVE_OFFLINE_FAILURES = /* @__PURE__ */ new Set([
  "bad_signature",
  "expired",
  "rejected",
  "no_sub"
]);
function jwksUrl(envId) {
  return `https://${envId}.api.tcloudbasegateway.com/auth/v1/certs`;
}
function userinfoUrl(envId) {
  return `https://${envId}.api.tcloudbasegateway.com/auth/v1/user/me`;
}
async function fetchJwks(envId, force = false) {
  const key = `jwks:${envId}`;
  const now = Date.now();
  const hit = JWKS_CACHE.get(key);
  if (!force && hit && hit.expiresAt > now) return hit.keys;
  if (force && hit && hit.expiresAt > now) {
    const last = JWKS_LAST_FORCED.get(key) || 0;
    if (now - last < JWKS_FORCE_MIN_INTERVAL_MS) return hit.keys;
  }
  if (force) JWKS_LAST_FORCED.set(key, now);
  const res = await fetch(jwksUrl(envId), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(AUTH_FETCH_TIMEOUT_MS)
  });
  if (!res.ok) throw new Error(`jwks http ${res.status}`);
  const body = await res.json();
  const raw = Array.isArray(body?.keys) ? body.keys : [];
  const keys = raw.filter(
    (k) => k && k.kty === "RSA" && typeof k.n === "string" && typeof k.e === "string" && // 未标 use 的视为签名密钥（网关实际就是这么返回的）
    (k.use === void 0 || k.use === "sig")
  ).map((k) => ({
    kid: typeof k.kid === "string" ? k.kid : "",
    kty: "RSA",
    alg: typeof k.alg === "string" ? k.alg : void 0,
    n: k.n,
    e: k.e
  }));
  if (keys.length === 0) throw new Error("jwks empty");
  JWKS_CACHE.set(key, { keys, expiresAt: now + JWKS_TTL_MS });
  return keys;
}
async function resolveViaUserinfo(token, envId) {
  const res = await fetch(userinfoUrl(envId), {
    headers: { Authorization: `Bearer ${token}`, accept: "application/json" },
    signal: AbortSignal.timeout(AUTH_FETCH_TIMEOUT_MS)
  });
  if (!res.ok) return null;
  const body = await res.json();
  const user = body.user && typeof body.user === "object" ? body.user : body;
  const uid = (typeof user.sub === "string" && user.sub || typeof user.id === "string" && user.id || typeof user.user_id === "string" && user.user_id || "").trim();
  if (!uid) return null;
  return { uid, claims: user };
}
async function verifyCbToken(authHeader, opts) {
  const token = extractBearer(authHeader);
  if (!token) return { ok: false, reason: "missing" };
  let offline = null;
  if (parseJwt(token)) {
    const loadKeys = async (force) => opts.jwksLoader ? opts.jwksLoader() : fetchJwks(opts.envId, force);
    let keys = null;
    try {
      keys = await loadKeys(false);
    } catch (e) {
      offline = { ok: false, reason: "unknown_kid", detail: `jwks fetch: ${e.message}` };
    }
    if (keys) {
      offline = verifyJwtWithJwks(token, keys, {
        now: opts.now,
        clockToleranceSec: opts.clockToleranceSec,
        envId: opts.envId
        // 传入 envId 才会校验 iss/aud
      });
      if (!offline.ok && offline.reason === "unknown_kid") {
        try {
          offline = verifyJwtWithJwks(token, await loadKeys(true), {
            now: opts.now,
            clockToleranceSec: opts.clockToleranceSec,
            envId: opts.envId
          });
        } catch {
        }
      }
      if (offline.ok) return offline;
      if (DEFINITIVE_OFFLINE_FAILURES.has(offline.reason)) return offline;
    }
  }
  if (opts.allowUserinfoFallback !== false) {
    try {
      const info = await (opts.userinfoFetcher ? opts.userinfoFetcher(token) : resolveViaUserinfo(token, opts.envId));
      const uid = typeof info?.uid === "string" ? info.uid.trim() : "";
      if (info && uid) {
        return { ok: true, uid, claims: info.claims, mode: "userinfo" };
      }
    } catch {
    }
  }
  return offline ?? { ok: false, reason: "malformed" };
}

// cloudbase/_shared/admin-core.ts
var COOKIE = {
  verify: "__Secure-ulink_admin_v",
  device: "__Secure-ulink_admin_d"
};
var TTL_SEC = { verify: 600, device: 30 * 86400, session: 2 * 3600 };
var VIEWS = /* @__PURE__ */ new Set(["overview", "users", "user", "orders", "feedback", "errors"]);
var PAGE = 50;
var VERIFY_PAD = 2e3;
function readAdminConfig(env) {
  const c = {
    origin: env.ADMIN_ORIGIN || "",
    uid: (env.ADMIN_UID || "").trim(),
    email: (env.ADMIN_EMAIL || "").trim().toLowerCase(),
    totpSecret: (env.ADMIN_TOTP_SECRET || "").trim(),
    sessionSecret: env.ADMIN_SESSION_SECRET || ""
  };
  const ok = /^https:\/\/[^/]+$/.test(c.origin) && c.uid && c.email.includes("@") && base32Decode(c.totpSecret).length >= 20 && c.sessionSecret.length >= 32;
  return ok ? c : null;
}
function base32Decode(s) {
  const out = [];
  let bits = 0;
  let value = 0;
  for (const ch of s.toUpperCase().replace(/=+$/, "")) {
    const i = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(ch);
    if (i < 0) return Buffer.alloc(0);
    value = (value << 5 | i) & 4095;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push(value >> bits & 255);
    }
  }
  return Buffer.from(out);
}
function totpAt(secret, step) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(step));
  const mac = (0, import_node_crypto2.createHmac)("sha1", base32Decode(secret)).update(msg).digest();
  const n = mac.readUInt32BE(mac[19] & 15) & 2147483647;
  return String(n % 1e6).padStart(6, "0");
}
var same = (a, b) => {
  const x = (0, import_node_crypto2.createHash)("sha256").update(a).digest();
  const y = (0, import_node_crypto2.createHash)("sha256").update(b).digest();
  return (0, import_node_crypto2.timingSafeEqual)(x, y);
};
function matchTotp(secret, code, nowMs) {
  const step = Math.floor(nowMs / 3e4);
  let hit = null;
  for (const s of [step - 1, step, step + 1]) if (same(totpAt(secret, s), code)) hit = s;
  return hit;
}
var keyFor = (c, kind) => (0, import_node_crypto2.createHmac)("sha256", c.sessionSecret).update(`ulink-admin:${kind}:${c.uid}`).digest();
function seal(c, kind, data, nowMs) {
  const iv = (0, import_node_crypto2.randomBytes)(12);
  const cipher = (0, import_node_crypto2.createCipheriv)("aes-256-gcm", keyFor(c, kind), iv);
  const plain = JSON.stringify({ exp: nowMs + TTL_SEC[kind] * 1e3, data });
  const body = Buffer.concat([cipher.update(plain, "utf8"), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
}
function unseal(c, kind, token, nowMs) {
  if (!token) return null;
  try {
    const raw = Buffer.from(token, "base64url");
    const d = (0, import_node_crypto2.createDecipheriv)("aes-256-gcm", keyFor(c, kind), raw.subarray(0, 12), { authTagLength: 16 });
    d.setAuthTag(raw.subarray(12, 28));
    const p = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8"));
    return typeof p.exp === "number" && p.exp > nowMs && typeof p.data === "string" ? p.data : null;
  } catch {
    return null;
  }
}
function readCookies(header) {
  const out = {};
  for (const part of (header || "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
var setCookie = (kind, value) => `${COOKIE[kind]}=${value}; Path=/admin-console; Max-Age=${value ? TTL_SEC[kind] : 0}; Secure; HttpOnly; SameSite=Strict`;
function createAdminHandler(c, ports, opts = {}) {
  const now = opts.now ?? Date.now;
  const minSendMs = opts.minSendMs ?? 1500;
  const reply = (status, body, cookies = []) => ({ status, body, cookies });
  const fail = (status, error, cookies = []) => reply(status, { error }, cookies);
  const allow = async (key, limit, secs) => await ports.rpc("consume_rate_limit", { p_key: `admin:${key}`, p_limit: limit, p_window_secs: secs }) === true;
  const audit = (action) => ports.rpc("fn_audit_write", {
    p_action: action,
    p_uid: c.uid,
    p_object_type: "admin",
    p_object_id: null,
    p_ip_hash: null,
    p_detail: {}
  });
  async function sendCode(email) {
    const pad = new Promise((r) => {
      setTimeout(r, minSendMs);
    });
    let id = "";
    if (same(email, c.email)) {
      if (!await allow("send", 5, 3600)) return fail(429, "\u9A8C\u8BC1\u7801\u53D1\u9001\u592A\u9891\u7E41\uFF0C\u8BF7\u4E00\u5C0F\u65F6\u540E\u518D\u8BD5");
      id = await ports.sendCode(c.email);
    }
    await pad;
    const token = seal(c, "verify", JSON.stringify({ id }).padEnd(VERIFY_PAD), now());
    return reply(200, { stage: "code" }, [setCookie("verify", token)]);
  }
  async function checkCode(cookies, code) {
    const raw = unseal(c, "verify", cookies[COOKIE.verify], now());
    if (!raw) return fail(400, "\u9A8C\u8BC1\u7801\u5DF2\u8FC7\u671F\uFF0C\u8BF7\u91CD\u65B0\u83B7\u53D6");
    const { id } = JSON.parse(raw);
    if (!id) return fail(400, "\u9A8C\u8BC1\u7801\u4E0D\u5BF9");
    if (!await allow("code", 10, 900)) return fail(429, "\u5C1D\u8BD5\u6B21\u6570\u8FC7\u591A\uFF0C\u8BF7 15 \u5206\u949F\u540E\u518D\u8BD5");
    const uid = await ports.verifyCode(c.email, id, code);
    if (!uid) return fail(400, "\u9A8C\u8BC1\u7801\u4E0D\u5BF9");
    if (!same(uid, c.uid)) return fail(403, "\u8FD9\u4E2A\u8D26\u53F7\u4E0D\u662F\u7BA1\u7406\u5458");
    await audit("admin_device");
    return reply(200, { stage: "totp" }, [setCookie("device", seal(c, "device", "1", now())), setCookie("verify", "")]);
  }
  async function checkTotp(code) {
    if (!await allow("totp", 5, 900)) return fail(429, "\u5C1D\u8BD5\u6B21\u6570\u8FC7\u591A\uFF0C\u8BF7 15 \u5206\u949F\u540E\u518D\u8BD5");
    if (!await allow("totp-day", 40, 86400)) return fail(429, "\u4ECA\u5929\u7684\u5C1D\u8BD5\u6B21\u6570\u5DF2\u7528\u5B8C\uFF0C\u8BF7\u660E\u5929\u518D\u8BD5");
    const step = matchTotp(c.totpSecret, code, now());
    if (step === null) return fail(400, "\u52A8\u6001\u9A8C\u8BC1\u7801\u4E0D\u5BF9");
    if (!await allow(`totp-used:${step}`, 1, 300)) return fail(400, "\u8FD9\u4E2A\u9A8C\u8BC1\u7801\u5DF2\u7ECF\u7528\u8FC7\uFF0C\u8BF7\u7B49\u4E0B\u4E00\u4E2A");
    await audit("admin_login");
    await ports.notifyLogin(new Date(now())).catch((e) => console.error("[admin-console] notify:", e instanceof Error ? e.message : "error"));
    return reply(200, { stage: "ok", session: seal(c, "session", "1", now()) });
  }
  async function read(view, b) {
    const offset = b.offset === void 0 ? 0 : b.offset;
    const q = b.q === void 0 ? "" : b.q;
    const filter = b.filter === void 0 ? "all" : b.filter;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > 1e6 || typeof q !== "string" || q.length > 120 || !["all", "pro", "banned"].includes(String(filter))) {
      return fail(400, "\u53C2\u6570\u4E0D\u5BF9");
    }
    const data = await ports.rpc("admin_read", { p_view: view, p_q: q, p_filter: filter, p_offset: offset });
    if (view === "user" && !data) return fail(404, "\u627E\u4E0D\u5230\u8FD9\u4E2A\u7528\u6237");
    if (data === null || typeof data !== "object") throw new Error("admin_read: unexpected result");
    const more = Array.isArray(data) && data.length > PAGE;
    return reply(200, { data: more ? data.slice(0, PAGE) : data, more });
  }
  return async function handle(req) {
    if (req.origin !== c.origin) return fail(403, "\u6765\u6E90\u4E0D\u5BF9");
    const cookies = readCookies(req.cookie);
    const device = unseal(c, "device", cookies[COOKIE.device], now()) !== null;
    const session = device && typeof req.body.session === "string" && unseal(c, "session", req.body.session, now()) !== null;
    const stage = session ? "ok" : device ? "totp" : "email";
    const { action, code, email } = req.body;
    try {
      if (action === "status") return reply(200, { stage });
      if (action === "logout") return reply(200, { stage: "email" }, Object.keys(COOKIE).map((k) => setCookie(k, "")));
      if (action === "send") {
        return typeof email === "string" && email.length <= 200 ? await sendCode(email.trim().toLowerCase()) : fail(400, "\u8BF7\u8F93\u5165\u90AE\u7BB1");
      }
      if (action === "code" || action === "totp") {
        if (typeof code !== "string" || !/^\d{6}$/.test(code)) return fail(400, "\u8BF7\u8F93\u5165 6 \u4F4D\u6570\u5B57");
        if (action === "code") return await checkCode(cookies, code);
        return device ? await checkTotp(code) : reply(401, { error: "\u8BF7\u5148\u9A8C\u8BC1\u90AE\u7BB1", stage });
      }
      if (typeof action === "string" && VIEWS.has(action)) {
        return session ? await read(action, req.body) : reply(401, { error: "\u767B\u5F55\u5DF2\u8FC7\u671F", stage });
      }
      return fail(404, "\u6CA1\u6709\u8FD9\u4E2A\u63A5\u53E3");
    } catch (e) {
      console.error("[admin-console]", String(action), e instanceof Error ? e.message : "error");
      return fail(503, "\u670D\u52A1\u6682\u65F6\u4E0D\u53EF\u7528\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5");
    }
  };
}
function createGatewayAuth(d) {
  const base = `https://${d.envId}.api.tcloudbasegateway.com/auth/v1`;
  const post = async (path, body) => {
    const res = await (d.fetch ?? fetch)(`${base}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: d.envId, ...body }),
      signal: AbortSignal.timeout(8e3)
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json };
  };
  return {
    async sendCode(email) {
      const r = await post("verification", { email, usage: "email", target: "USER" });
      const id = r.json.verification_id;
      if (!r.ok || typeof id !== "string" || !id) throw new Error(`send code: ${r.status} ${String(r.json.error || "")}`);
      return id;
    },
    async verifyCode(email, verificationId, code) {
      const v = await post("verification/verify", { verification_id: verificationId, verification_code: code });
      if (v.status >= 500) throw new Error(`verify code: ${v.status}`);
      const token = v.json.verification_token;
      if (!v.ok || typeof token !== "string") return null;
      const s = await post("signin", { username: email, verification_token: token });
      const access = s.json.access_token;
      if (!s.ok || typeof access !== "string") throw new Error(`signin: ${s.status} ${String(s.json.error || "")}`);
      return d.verifyToken(`Bearer ${access}`);
    }
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  TTL_SEC,
  base32Decode,
  createAdminHandler,
  createGatewayAuth,
  matchTotp,
  readAdminConfig,
  seal,
  totpAt,
  unseal,
  verifyCbToken
});
