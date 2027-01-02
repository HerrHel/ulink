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
  InputError: () => InputError,
  TTL_SEC: () => TTL_SEC,
  base32Decode: () => base32Decode,
  createAdminHandler: () => createAdminHandler,
  createGatewayAuth: () => createGatewayAuth,
  deviceName: () => deviceName,
  diagnose: () => diagnose,
  matchTotp: () => matchTotp,
  readAdminConfig: () => readAdminConfig,
  readPasskey: () => readPasskey,
  seal: () => seal,
  sendAlerts: () => sendAlerts,
  sendBillingAlerts: () => sendBillingAlerts,
  summarizeDevices: () => summarizeDevices,
  totpAt: () => totpAt,
  unseal: () => unseal,
  verifyAssertion: () => verifyAssertion,
  verifyCbToken: () => verifyCbToken
});
module.exports = __toCommonJS(admin_core_exports);
var import_node_crypto2 = require("node:crypto");

// cloudbase/_shared/gateway-auth.ts
function createGatewayAuth(d) {
  const base = `https://${d.envId}.api.tcloudbasegateway.com/auth/v1`;
  const send = async (method, path, body, access, timeoutMs = 8e3) => {
    const res = await (d.fetch ?? fetch)(`${base}/${path}`, {
      method,
      headers: { "Content-Type": "application/json", ...access ? { Authorization: `Bearer ${access}` } : {} },
      ...body ? { body: JSON.stringify(body) } : {},
      signal: AbortSignal.timeout(timeoutMs)
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json };
  };
  const post = (path, body) => send("POST", path, { client_id: d.envId, ...body });
  const verifyOwner = async (email, verificationId, code) => {
    const v = await post("verification/verify", { verification_id: verificationId, verification_code: code });
    if (v.status >= 500) throw new Error(`verify code: ${v.status}`);
    const token = v.json.verification_token;
    if (!v.ok || typeof token !== "string") return null;
    const s = await post("signin", { username: email, verification_token: token });
    const access = s.json.access_token;
    if (!s.ok || typeof access !== "string") throw new Error(`signin: ${s.status} ${String(s.json.error || "")}`);
    const uid = await d.verifyToken(`Bearer ${access}`);
    if (!uid) return null;
    return {
      uid,
      async deleteAccount() {
        const g = await send("POST", "user/sudo", { verification_token: token }, access, 4e3);
        const sudo = g.json.sudo_token;
        if (!g.ok || typeof sudo !== "string" || !sudo) throw new Error(`sudo: ${g.status} ${String(g.json.error || "")}`);
        const r = await send("DELETE", `user/me?sudo_token=${encodeURIComponent(sudo)}`, void 0, access, 6e3);
        if (!r.ok) throw new Error(`delete account: ${r.status} ${String(r.json.error || "")}`);
      }
    };
  };
  return {
    async sendCode(email) {
      const r = await post("verification", { email, usage: "email", target: "USER" });
      const id = r.json.verification_id;
      if (!r.ok || typeof id !== "string" || !id) throw new Error(`send code: ${r.status} ${String(r.json.error || "")}`);
      return id;
    },
    verifyOwner,
    verifyCode: async (email, verificationId, code) => (await verifyOwner(email, verificationId, code))?.uid ?? null
  };
}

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
var TTL_SEC = { verify: 600, device: 30 * 86400, session: 2 * 3600, challenge: 120 };
var VIEWS = /* @__PURE__ */ new Set(["overview", "users", "user", "diag", "orders", "codes", "feedback", "feedback_image", "errors"]);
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
var sha256 = (s) => (0, import_node_crypto2.createHash)("sha256").update(s).digest();
var B64 = /^[\w-]{1,2000}$/;
function readPasskey(spki) {
  try {
    const key = (0, import_node_crypto2.createPublicKey)({ key: Buffer.from(spki, "base64url"), format: "der", type: "spki" });
    const d = key.asymmetricKeyDetails;
    const ok = key.asymmetricKeyType === "ec" && d?.namedCurve === "prime256v1" || key.asymmetricKeyType === "rsa" && (d?.modulusLength ?? 0) >= 2048;
    return ok ? key : null;
  } catch {
    return null;
  }
}
function verifyAssertion(a, spki, challenge, origin) {
  const key = readPasskey(spki);
  if (!key) return false;
  try {
    const clientData = Buffer.from(a.clientData, "base64url");
    const authData = Buffer.from(a.authData, "base64url");
    const c = JSON.parse(clientData.toString("utf8"));
    return c.type === "webauthn.get" && c.challenge === challenge.toString("base64url") && c.origin === origin && c.crossOrigin !== true && authData.length >= 37 && authData.subarray(0, 32).equals(sha256(new URL(origin).hostname)) && (authData[32] & 5) === 5 && (0, import_node_crypto2.verify)("sha256", Buffer.concat([authData, sha256(clientData)]), key, Buffer.from(a.signature, "base64url"));
  } catch {
    return false;
  }
}
var InputError = class extends Error {
};
var text = (v, re, name) => {
  if (typeof v !== "string" || !re.test(v)) throw new InputError(`${name}\u4E0D\u5BF9`);
  return v;
};
var int = (v, min, max, name) => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw new InputError(`${name}\u5FC5\u987B\u662F ${min}\uFF5E${max} \u7684\u6574\u6570`);
  return v;
};
var ID = /^[\w-]{1,80}$/;
var UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
var replyText = (v) => {
  const s = typeof v === "string" ? v.trim() : "";
  if (!s) throw new InputError("\u8BF7\u586B\u5199\u56DE\u4FE1\u5185\u5BB9");
  if (s.length > 1e3) throw new InputError("\u56DE\u4FE1\u6700\u591A 1000 \u5B57");
  return s;
};
var CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
function newCodes(count) {
  const out = /* @__PURE__ */ new Set();
  while (out.size < count) out.add(Array.from({ length: 8 }, () => CODE_CHARS[(0, import_node_crypto2.randomInt)(CODE_CHARS.length)]).join(""));
  return [...out];
}
var OPS = /* @__PURE__ */ new Map([
  ["grant", { title: "\u5EF6\u957F\u4F1A\u5458", parse: (a) => ({ uid: text(a.uid, ID, "\u7528\u6237 ID"), days: int(a.days, 1, 366, "\u5929\u6570") }) }],
  ["ban", { title: "\u5C01\u7981\u7528\u6237", parse: (a) => ({ uid: text(a.uid, ID, "\u7528\u6237 ID"), days: a.days === null ? null : int(a.days, 1, 3650, "\u5929\u6570") }) }],
  ["unban", { title: "\u89E3\u9664\u5C01\u7981", parse: (a) => ({ uid: text(a.uid, ID, "\u7528\u6237 ID") }) }],
  ["mark_internal", { title: "\u6807\u4E3A\u5185\u90E8\u8D26\u53F7", parse: (a) => ({ uid: text(a.uid, ID, "\u7528\u6237 ID") }) }],
  ["unmark_internal", { title: "\u53D6\u6D88\u5185\u90E8\u8D26\u53F7\u6807\u8BB0", parse: (a) => ({ uid: text(a.uid, ID, "\u7528\u6237 ID") }) }],
  ["refund", { title: "\u767B\u8BB0\u9000\u6B3E", parse: (a) => ({ orderId: text(a.orderId, ID, "\u8BA2\u5355\u53F7"), cents: int(a.cents, 1, 1e8, "\u9000\u6B3E\u91D1\u989D\uFF08\u5206\uFF09") }) }],
  // cents 是页面上确认过的金额，只用来核对；实际退多少由订单算（admin_refund_begin）
  ["channel_refund", { title: "\u539F\u8DEF\u9000\u6B3E", parse: (a) => ({ orderId: text(a.orderId, ID, "\u8BA2\u5355\u53F7"), cents: int(a.cents, 1, 1e8, "\u9000\u6B3E\u91D1\u989D\uFF08\u5206\uFF09") }) }],
  ["codes", { title: "\u521B\u5EFA\u5151\u6362\u7801", parse: (a) => ({ plan: text(a.plan, ID, "\u5957\u9910"), days: int(a.days, 1, 365, "\u6709\u6548\u671F"), codes: newCodes(int(a.count, 1, 10, "\u6570\u91CF")) }) }],
  ["resolve", { title: "\u6807\u8BB0\u5F02\u5E38\u6536\u6B3E\u5DF2\u5904\u7406", parse: (a) => ({ orderId: text(a.orderId, ID, "\u8BA2\u5355\u53F7") }) }],
  ["void", { title: "\u4F5C\u5E9F\u5151\u6362\u7801", parse: (a) => ({ orderId: text(a.orderId, ID, "\u5151\u6362\u7801\u7F16\u53F7") }) }],
  ["reply", { title: "\u56DE\u590D\u53CD\u9988", parse: (a) => ({ feedbackId: text(a.feedbackId, UUID, "\u53CD\u9988\u7F16\u53F7"), reply: replyText(a.reply) }) }]
]);
var REASONS = {
  daily_limit: "24 \u5C0F\u65F6\u5185\u7684\u64CD\u4F5C\u6B21\u6570\u5DF2\u8FBE\u4E0A\u9650\uFF0830 \u6B21\uFF09\uFF0C\u6025\u7528\u8BF7\u5728\u7535\u8111\u4E0A\u64CD\u4F5C",
  codes_daily_limit: "24 \u5C0F\u65F6\u5185\u6700\u591A\u521B\u5EFA 30 \u4E2A\u5151\u6362\u7801",
  feedback_no_account: "\u8FD9\u6761\u53CD\u9988\u6CA1\u6709\u5173\u8054\u8D26\u53F7\uFF0C\u6216\u5BF9\u65B9\u5DF2\u6CE8\u9500\uFF0C\u4E0D\u80FD\u7AD9\u5185\u56DE\u4FE1",
  user_not_found: "\u627E\u4E0D\u5230\u8FD9\u4E2A\u7528\u6237",
  account_closed: "\u8FD9\u4E2A\u8D26\u53F7\u5DF2\u6CE8\u9500\uFF0C\u4E0D\u80FD\u518D\u64CD\u4F5C",
  already_permanent: "\u8BE5\u7528\u6237\u5DF2\u662F\u6C38\u4E45\u4F1A\u5458\uFF0C\u65E0\u9700\u5EF6\u957F",
  self_ban: "\u4E0D\u80FD\u5C01\u7981\u81EA\u5DF1\u7684\u8D26\u53F7",
  not_banned: "\u8BE5\u7528\u6237\u5F53\u524D\u6CA1\u6709\u88AB\u5C01\u7981",
  already_internal: "\u8FD9\u4E2A\u8D26\u53F7\u5DF2\u7ECF\u662F\u5185\u90E8\u8D26\u53F7",
  not_internal: "\u8FD9\u4E2A\u8D26\u53F7\u6CA1\u6709\u6807\u4E3A\u5185\u90E8\u8D26\u53F7",
  order_not_found: "\u627E\u4E0D\u5230\u8FD9\u7B14\u5FAE\u4FE1 / \u652F\u4ED8\u5B9D\u8BA2\u5355",
  not_paid: "\u8FD9\u7B14\u8BA2\u5355\u4E0D\u662F\u5DF2\u652F\u4ED8\u72B6\u6001",
  invalid_refund_amount: "\u9000\u6B3E\u91D1\u989D\u4E0D\u5BF9",
  refund_exceeds_order: "\u7D2F\u8BA1\u9000\u6B3E\u8D85\u8FC7\u4E86\u8BA2\u5355\u91D1\u989D",
  already_refunded: "\u8FD9\u7B14\u8BA2\u5355\u5DF2\u7ECF\u9000\u8FC7\u6B3E\u4E86",
  refund_pending: "\u8FD9\u7B14\u8BA2\u5355\u7684\u539F\u8DEF\u9000\u6B3E\u8FD8\u6CA1\u786E\u8BA4\u7ED3\u679C\uFF0C\u8BF7\u5148\u518D\u70B9\u4E00\u6B21\u300C\u539F\u8DEF\u9000\u6B3E\u300D\u6838\u5BF9\u3002\u786E\u5B9E\u8981\u767B\u8BB0\u90E8\u5206\u9000\u6B3E\uFF0C\u8BF7\u8FC7 24 \u5C0F\u65F6\u518D\u64CD\u4F5C",
  refund_amount_changed: "\u8BA2\u5355\u7684\u53EF\u9000\u91D1\u989D\u5DF2\u7ECF\u53D8\u5316\uFF0C\u8BF7\u5237\u65B0\u540E\u91CD\u8BD5",
  refund_daily_count: "24 \u5C0F\u65F6\u5185\u6700\u591A\u539F\u8DEF\u9000\u6B3E 5 \u7B14\uFF0C\u8D85\u51FA\u7684\u8BF7\u5230\u5546\u6237\u540E\u53F0\u9000\u6B3E\u540E\u518D\u767B\u8BB0",
  refund_daily_amount: "24 \u5C0F\u65F6\u5185\u539F\u8DEF\u9000\u6B3E\u5408\u8BA1\u4E0D\u80FD\u8D85\u8FC7 300 \u5143\uFF0C\u8D85\u51FA\u7684\u8BF7\u5230\u5546\u6237\u540E\u53F0\u9000\u6B3E\u540E\u518D\u767B\u8BB0",
  plan_inactive: "\u8FD9\u4E2A\u5957\u9910\u5DF2\u505C\u7528",
  not_unfulfilled: "\u8FD9\u7B14\u6536\u6B3E\u5DF2\u7ECF\u5904\u7406\u8FC7\u4E86",
  code_not_pending: "\u8FD9\u4E2A\u5151\u6362\u7801\u5DF2\u88AB\u4F7F\u7528\u3001\u5DF2\u4F5C\u5E9F\u6216\u5DF2\u8FC7\u671F"
};
var REFUND_MAIL_MS = 5e3;
var PAY_REASONS = {
  user_gone: "\u4ED8\u6B3E\u65F6\u8D26\u53F7\u5DF2\u6CE8\u9500\uFF0C\u4F1A\u5458\u6CA1\u6CD5\u53D1\u653E\uFF0C\u9700\u8981\u9000\u6B3E",
  refunded: "\u8BA2\u5355\u9000\u6B3E\u540E\u53C8\u6536\u5230\u4E00\u7B14\u4ED8\u6B3E\uFF0C\u9700\u8981\u9000\u6B3E",
  amount_mismatch: "\u5B9E\u4ED8\u91D1\u989D\u4E0E\u8BA2\u5355\u4E0D\u7B26\uFF0C\u4F1A\u5458\u6CA1\u6709\u53D1\u653E\uFF0C\u8BF7\u6838\u5BF9\u540E\u9000\u6B3E",
  already_permanent: "\u5BF9\u65B9\u5DF2\u662F\u6C38\u4E45\u4F1A\u5458\uFF0C\u591A\u4ED8\u4E86\u4E00\u7B14\uFF0C\u9700\u8981\u9000\u6B3E",
  uncertain: "\u591A\u6B21\u67E5\u8BE2\u90FD\u6CA1\u67E5\u5230\u662F\u5426\u5DF2\u4ED8\u6B3E\uFF0C\u8BF7\u5230\u5546\u6237\u540E\u53F0\u6838\u5BF9"
};
async function sendBillingAlerts(ports, origin) {
  const rows = await ports.rpc("list_billing_alerts", {});
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return 0;
  const items = list.map((a, i) => [
    `${i + 1}. ${PAY_REASONS[a.reason] ?? `\u65E0\u6CD5\u53D1\u8D27\uFF08${a.reason}\uFF09`}`,
    `\u91D1\u989D\uFF1A${a.cents === null ? "\u672A\u77E5" : `${(a.cents / 100).toFixed(2)} \u5143`}\uFF08${a.channel === "wechat" ? "\u5FAE\u4FE1" : "\u652F\u4ED8\u5B9D"}\uFF09`,
    `\u65F6\u95F4\uFF1A${new Date(a.at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`,
    `\u8BA2\u5355\u53F7\uFF1A${a.order_id}`,
    a.channel_order_id && `\u6E20\u9053\u5355\u53F7\uFF1A${a.channel_order_id}`
  ].filter(Boolean).join("\n"));
  await ports.notify(
    `\u4E0E\u94FE\uFF1A\u6709 ${list.length} \u7B14\u6536\u6B3E\u9700\u8981\u5904\u7406`,
    `${items.join("\n\n")}

\u7CFB\u7EDF\u4E0D\u4F1A\u81EA\u52A8\u9000\u6B3E\u3002\u8BF7\u5728\u5FAE\u4FE1\u6216\u652F\u4ED8\u5B9D\u5546\u6237\u540E\u53F0\u5904\u7406\uFF0C\u518D\u5230 ${origin} \u7684\u8BA2\u5355\u9875\u6807\u8BB0\u3002`
  );
  await ports.rpc("mark_billing_alerts", { p_keys: list.map((a) => a.key) });
  return list.length;
}
async function sendClosedAlert(ports, origin) {
  const rows = await ports.rpc("list_closed_alerts", {});
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return 0;
  const day = (ms) => new Date(ms).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai", month: "long", day: "numeric" });
  const first = Date.parse(list[0].at);
  await ports.notify(
    `\u4E0E\u94FE\uFF1A\u6709 ${list.length} \u4E2A\u5DF2\u6CE8\u9500\u8D26\u53F7\u5F85\u5220\u9664`,
    `\u6709 ${list.length} \u4E2A\u8D26\u53F7\u5DF2\u6CE8\u9500\uFF0C\u4E66\u7B7E\u7B49\u6570\u636E\u5DF2\u6E05\u7A7A\uFF0C\u4F46\u767B\u5F55\u8BB0\u5F55\u6CA1\u80FD\u81EA\u52A8\u5220\u9664\uFF08\u51FA\u9519\uFF0C\u6216\u8D26\u53F7\u5728\u5C01\u7981\u4E2D\uFF09\uFF0C\u9700\u8981\u4F60\u624B\u52A8\u5220\u3002

\u6700\u65E9\u6CE8\u9500\uFF1A${day(first)}
\u8BF7\u5728 ${day(first + 3 * DAY)} \u524D\u5220\u9664\uFF08\u9690\u79C1\u653F\u7B56\u627F\u8BFA 3 \u4E2A\u5DE5\u4F5C\u65E5\u5185\u79FB\u9664\uFF09

\u5230 ${origin} \u7684\u7528\u6237\u9875\u9009\u300C\u5DF2\u6CE8\u9500\u300D\u6838\u5BF9\u90AE\u7BB1\uFF0C\u518D\u5230\u4E91\u5F00\u53D1\u63A7\u5236\u53F0\u7684\u7528\u6237\u7BA1\u7406\u91CC\u5220\u9664\u3002\u6CA1\u5220\u5B8C\u4E4B\u524D\uFF0C\u6BCF\u5929\u4F1A\u518D\u63D0\u9192\u4E00\u6B21\u3002`
  );
  await ports.rpc("mark_billing_alerts", { p_keys: list.map((a) => a.key) });
  return 1;
}
async function sendRefundAlerts(ports, origin) {
  const rows = await ports.rpc("list_refund_alerts", {});
  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) return 0;
  const items = list.map((a, i) => [
    `${i + 1}. ${a.kind === "failed" ? `\u5FAE\u4FE1\u53D7\u7406\u540E\u6CA1\u6709\u9000\u6210\uFF0C\u94B1\u6CA1\u5230\u7528\u6237\u624B\u91CC${a.registered ? "\uFF0C\u4F46\u4F1A\u5458\u5DF2\u6309\u9000\u6B3E\u5904\u7406" : ""}\u3002\u8BF7\u5230\u5FAE\u4FE1\u5546\u6237\u5E73\u53F0\u5904\u7406` : "\u539F\u8DEF\u9000\u6B3E\u8FD8\u6CA1\u786E\u8BA4\u7ED3\u679C\uFF0C\u53EF\u80FD\u5DF2\u9000\u4E5F\u53EF\u80FD\u6CA1\u9000\u3002\u8BF7\u5230\u540E\u53F0\u5BF9\u8FD9\u7B14\u8BA2\u5355\u518D\u70B9\u4E00\u6B21\u300C\u539F\u8DEF\u9000\u6B3E\u300D\u6838\u5BF9\uFF0C\u4E0D\u4F1A\u91CD\u590D\u9000\u94B1"}`,
    `\u91D1\u989D\uFF1A${a.cents === null ? "\u672A\u77E5" : `${(a.cents / 100).toFixed(2)} \u5143`}\uFF08${a.channel === "wechat" ? "\u5FAE\u4FE1" : "\u652F\u4ED8\u5B9D"}\uFF09`,
    `\u65F6\u95F4\uFF1A${new Date(a.at).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}`,
    `\u8BA2\u5355\u53F7\uFF1A${a.order_id}`,
    `\u9000\u6B3E\u5355\u53F7\uFF1A${a.refund_no}`
  ].join("\n"));
  await ports.notify(`\u4E0E\u94FE\uFF1A\u6709 ${list.length} \u7B14\u9000\u6B3E\u9700\u8981\u5904\u7406`, `${items.join("\n\n")}

\u540E\u53F0\u5730\u5740\uFF1A${origin}`);
  await ports.rpc("mark_billing_alerts", { p_keys: list.map((a) => a.key) });
  return list.length;
}
async function sendAlerts(ports, origin) {
  const done = await Promise.allSettled([sendBillingAlerts(ports, origin), sendClosedAlert(ports, origin), sendRefundAlerts(ports, origin)]);
  const bad = done.find((r) => r.status === "rejected");
  if (bad) throw bad.reason;
  return done.reduce((n, r) => n + (r.status === "fulfilled" ? r.value : 0), 0);
}
var DAY = 864e5;
var MASS = 50;
function diagnose(d, nowMs) {
  const out = [];
  const add = (level, text2) => {
    out.push({ level, text: text2 });
  };
  const gone = d.trashed + d.purged;
  const total = d.live + gone;
  const biggest = (kinds) => Math.max(0, ...d.events.filter((e) => e.item === "bookmarks" && kinds.includes(e.kind)).map((e) => e.n));
  const removed = biggest(["trash", "purge"]);
  if (biggest(["add"]) >= MASS && d.live < total * 0.2) add("bad", `\u66FE\u4E00\u6B21\u5B58\u5165 ${biggest(["add"])} \u6761\u4E66\u7B7E\uFF0C\u73B0\u5728\u53EA\u5269 ${d.live} \u6761`);
  else if (removed >= MASS && removed >= total * 0.3) add("bad", `\u66FE\u5728\u77ED\u65F6\u95F4\u5185\u5220\u9664 ${removed} \u6761\u4E66\u7B7E\uFF0C\u73B0\u5728\u8FD8\u6709 ${d.live} \u6761`);
  else if (d.live === 0 && gone > 0) add("warn", `\u73B0\u5728\u6CA1\u6709\u4E66\u7B7E\uFF1A${gone} \u6761\u90FD\u5DF2\u5220\u9664${d.purged ? `\uFF0C\u5176\u4E2D ${d.purged} \u6761\u662F\u5F7B\u5E95\u5220\u9664` : ""}`);
  else if (total === 0) add("warn", "\u4E91\u7AEF\u4ECE\u6765\u6CA1\u6709\u8FC7\u4E66\u7B7E\uFF0C\u53EF\u80FD\u4E00\u76F4\u6CA1\u540C\u6B65\u6210\u529F");
  if (d.dup_charges > 0) add("bad", `\u540C\u4E00\u6B21 AI \u63D0\u95EE\u88AB\u91CD\u590D\u6263\u4E86 ${d.dup_charges} \u6B21`);
  else if (d.fast_charges >= 3) add("warn", `1 \u5206\u949F\u5185\u6263\u4E86 ${d.fast_charges} \u6B21 AI\uFF0C\u53EF\u80FD\u662F\u91CD\u590D\u6263\u6B21`);
  if (d.errors7 > 0) add("bad", `\u8FD1 7 \u5929\u6709 ${d.errors7} \u6B21\u62A5\u9519`);
  if (!d.pro && d.trial_limit > 0 && d.trial_used >= d.trial_limit) add("warn", `${d.trial_limit} \u6B21\u514D\u8D39 AI \u5DF2\u7528\u5B8C`);
  const born = Date.parse(d.created_at);
  const last = d.last_active ? Date.parse(d.last_active) : born;
  if (nowMs - born > 3 * DAY && last - born < DAY) add("warn", "\u6CE8\u518C\u5F53\u5929\u4E4B\u540E\uFF0C\u4E91\u7AEF\u6CA1\u6709\u65B0\u7684\u8BB0\u5F55");
  return out;
}
var BROWSERS = [
  [/MicroMessenger/i, "\u5FAE\u4FE1\u5185\u6253\u5F00"],
  [/Quark/i, "\u5938\u514B"],
  [/VivoBrowser/i, "vivo \u6D4F\u89C8\u5668"],
  [/HuaweiBrowser/i, "\u534E\u4E3A\u6D4F\u89C8\u5668"],
  [/MiuiBrowser/i, "\u5C0F\u7C73\u6D4F\u89C8\u5668"],
  [/HeyTapBrowser/i, "OPPO \u6D4F\u89C8\u5668"],
  [/SamsungBrowser/i, "\u4E09\u661F\u6D4F\u89C8\u5668"],
  [/UCBrowser/i, "UC \u6D4F\u89C8\u5668"],
  [/QQBrowser|\bQQ\//i, "QQ \u6D4F\u89C8\u5668"],
  [/\bEdg(?:e|A|iOS)?\//, "Edge"],
  [/\bOPR\//, "Opera"],
  [/Firefox|FxiOS/i, "Firefox"],
  [/CriOS|Chrome\//, "Chrome"],
  [/Safari\//, "Safari"]
];
function deviceName(ua) {
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? /Mobile/.test(ua) ? "\u5B89\u5353\u624B\u673A" : "\u5B89\u5353\u5E73\u677F" : /Windows/.test(ua) ? "Windows \u7535\u8111" : /Macintosh/.test(ua) ? "Mac \u7535\u8111" : /CrOS/.test(ua) ? "Chromebook" : /Linux/.test(ua) ? "Linux \u7535\u8111" : "\u5176\u4ED6\u8BBE\u5907";
  const browser = BROWSERS.find(([re]) => re.test(ua))?.[1];
  return browser ? `${os} \xB7 ${browser}` : os;
}
function summarizeDevices(rows) {
  if (!Array.isArray(rows)) return null;
  const latest = /* @__PURE__ */ new Map();
  for (const r of rows) {
    if (typeof r?.ua !== "string" || typeof r.at !== "string") continue;
    const name = deviceName(r.ua);
    const prev = latest.get(name);
    if (!prev || Date.parse(r.at) > Date.parse(prev)) latest.set(name, r.at);
  }
  return [...latest].map(([name, at]) => ({ name, at })).sort((a, b) => Date.parse(b.at) - Date.parse(a.at));
}
function createAdminHandler(c, ports, opts = {}) {
  const now = opts.now ?? Date.now;
  const minSendMs = opts.minSendMs ?? 1500;
  const rpc = async (name, args) => {
    const v = await ports.rpc(name, args);
    return v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 0 ? null : v;
  };
  const reply = (status, body, cookies = []) => ({ status, body, cookies });
  const fail = (status, error, cookies = []) => reply(status, { error }, cookies);
  const allow = async (key, limit, secs) => await rpc("consume_rate_limit", { p_key: `admin:${key}`, p_limit: limit, p_window_secs: secs }) === true;
  const audit = (action) => rpc("fn_audit_write", {
    p_action: action,
    p_uid: c.uid,
    p_object_type: "admin",
    p_object_id: null,
    p_ip_hash: null,
    p_detail: {}
  });
  const epoch = (0, import_node_crypto2.createHmac)("sha256", c.sessionSecret).update(`ulink-admin:passkey-epoch:${c.uid}`).digest("base64url");
  const passkey = (op, args = {}) => rpc("admin_passkey", { p_op: op, p_epoch: epoch, p_args: args });
  const writeBind = (b) => sha256(JSON.stringify([b.op, b.opId, b.args])).toString("base64url");
  const newChallenge = (bind) => {
    const token = seal(c, "challenge", bind, now());
    return reply(200, { token, challenge: sha256(token).toString("base64url"), rpId: new URL(c.origin).hostname });
  };
  async function usePasskey(input, bind) {
    const bad = () => fail(400, "\u6307\u7EB9\u9A8C\u8BC1\u6CA1\u6709\u901A\u8FC7\uFF0C\u8BF7\u91CD\u8BD5\u6216\u6539\u7528\u52A8\u6001\u7801");
    if (!input || typeof input !== "object") return bad();
    const p = input;
    for (const v of [p.token, p.id, p.clientData, p.authData, p.signature]) if (typeof v !== "string" || !B64.test(v)) return bad();
    const token = p.token;
    if (unseal(c, "challenge", token, now()) !== bind) return bad();
    const key = await passkey("find", { id: p.id });
    if (typeof key !== "string") return fail(400, "\u8FD9\u53F0\u8BBE\u5907\u7684\u6307\u7EB9\u6CA1\u6709\u7ED1\u5B9A\u6216\u5DF2\u88AB\u79FB\u9664\uFF0C\u8BF7\u6539\u7528\u52A8\u6001\u7801");
    const challenge = sha256(token);
    if (!verifyAssertion(p, key, challenge, c.origin)) return bad();
    if (!await allow(`pk-used:${challenge.toString("base64url")}`, 1, 300)) return bad();
    await passkey("used", { id: p.id });
    return null;
  }
  async function addPasskey(b) {
    if (typeof b.id !== "string" || !B64.test(b.id) || typeof b.key !== "string" || !B64.test(b.key) || !readPasskey(b.key)) {
      return fail(400, "\u8FD9\u53F0\u8BBE\u5907\u7684\u901A\u884C\u5BC6\u94A5\u7C7B\u578B\u4E0D\u652F\u6301");
    }
    const name = typeof b.name === "string" && b.name.trim() ? b.name.trim().slice(0, 40) : "\u672A\u547D\u540D\u8BBE\u5907";
    if (typeof b.code !== "string" || !/^\d{6}$/.test(b.code)) return fail(400, "\u8BF7\u8F93\u5165 6 \u4F4D\u52A8\u6001\u7801");
    const bad = await useTotp("op", 10, b.code);
    if (bad) return bad;
    if (await passkey("add", { id: b.id, key: b.key, name, actor: c.uid }) !== true) return fail(409, "\u6700\u591A\u7ED1\u5B9A 5 \u53F0\u8BBE\u5907\uFF0C\u8BF7\u5148\u79FB\u9664\u4E0D\u7528\u7684");
    await notify("\u4E0E\u94FE\u540E\u53F0\u7ED1\u5B9A\u4E86\u65B0\u7684\u6307\u7EB9\u8BBE\u5907", `\u8BBE\u5907\uFF1A${name}`);
    return reply(200, {});
  }
  async function removePasskey(id) {
    if (typeof id !== "string" || await passkey("remove", { id, actor: c.uid }) !== true) return fail(404, "\u627E\u4E0D\u5230\u8FD9\u53F0\u8BBE\u5907");
    await notify("\u4E0E\u94FE\u540E\u53F0\u79FB\u9664\u4E86\u6307\u7EB9\u8BBE\u5907", "\u6709\u4E00\u53F0\u8BBE\u5907\u7684\u6307\u7EB9\u767B\u5F55\u88AB\u79FB\u9664\u3002");
    return reply(200, {});
  }
  async function passkeyLogin(input) {
    const bad = await usePasskey(input, "login");
    if (bad) return bad;
    await audit("admin_login");
    await notify("\u4E0E\u94FE\u540E\u53F0\u767B\u5F55\u63D0\u9192", "\u4F60\u7684\u4E0E\u94FE\u540E\u53F0\u6709\u4E00\u6B21\u6307\u7EB9 / \u9762\u5BB9\u767B\u5F55\u3002");
    return reply(200, { stage: "ok", session: seal(c, "session", "1", now()) }, [setCookie("device", seal(c, "device", "1", now()))]);
  }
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
  async function useTotp(bucket, perWindow, code) {
    if (!await allow(bucket, perWindow, 900)) return fail(429, "\u5C1D\u8BD5\u6B21\u6570\u8FC7\u591A\uFF0C\u8BF7 15 \u5206\u949F\u540E\u518D\u8BD5");
    if (!await allow(`${bucket}-day`, 40, 86400)) return fail(429, "\u4ECA\u5929\u7684\u5C1D\u8BD5\u6B21\u6570\u5DF2\u7528\u5B8C\uFF0C\u8BF7\u660E\u5929\u518D\u8BD5");
    const step = matchTotp(c.totpSecret, code, now());
    if (step === null) return fail(400, "\u52A8\u6001\u9A8C\u8BC1\u7801\u4E0D\u5BF9");
    if (!await allow(`totp-used:${step}`, 1, 300)) return fail(400, "\u8FD9\u4E2A\u9A8C\u8BC1\u7801\u5DF2\u7ECF\u7528\u8FC7\uFF0C\u8BF7\u7B49\u4E0B\u4E00\u4E2A");
    return null;
  }
  async function notify(subject, what, limitMs) {
    const when = new Date(now()).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" });
    const body = `${what}
\u65F6\u95F4\uFF1A${when}\uFF08\u5317\u4EAC\u65F6\u95F4\uFF09

\u5982\u679C\u4E0D\u662F\u4F60\u672C\u4EBA\uFF0C\u8BF7\u7ACB\u5373\u5728\u7535\u8111\u4E0A\u91CD\u65B0\u751F\u6210\u5BC6\u94A5\uFF08docs/ADMIN_CONSOLE.md\u300C\u7D27\u6025\u505C\u7528\u300D\uFF09\u3002`;
    await ports.notify(subject, body, limitMs).catch((e) => console.error("[admin-console] notify:", e instanceof Error ? e.message : "error"));
  }
  async function checkTotp(code) {
    const bad = await useTotp("totp", 5, code);
    if (bad) return bad;
    await audit("admin_login");
    await notify("\u4E0E\u94FE\u540E\u53F0\u767B\u5F55\u63D0\u9192", "\u4F60\u7684\u4E0E\u94FE\u540E\u53F0\u6709\u4E00\u6B21\u767B\u5F55\u3002");
    return reply(200, { stage: "ok", session: seal(c, "session", "1", now()) });
  }
  async function write(b, challengeOnly = false) {
    const spec = typeof b.op === "string" ? OPS.get(b.op) : void 0;
    if (!spec) return fail(404, "\u6CA1\u6709\u8FD9\u4E2A\u64CD\u4F5C");
    if (typeof b.opId !== "string" || !/^[\w-]{16,64}$/.test(b.opId)) return fail(400, "\u64CD\u4F5C\u7F16\u53F7\u4E0D\u5BF9");
    if (!b.args || typeof b.args !== "object") return fail(400, "\u53C2\u6570\u4E0D\u5BF9");
    let args;
    try {
      args = spec.parse(b.args);
      const note = b.op === "reply" ? spec.title : b.args.note;
      args.note = typeof note === "string" ? note.trim() : "";
      if (!args.note) throw new InputError("\u8BF7\u586B\u5199\u539F\u56E0\u6216\u7528\u9014");
      if (args.note.length > 200) throw new InputError("\u539F\u56E0\u6216\u7528\u9014\u6700\u591A 200 \u5B57");
    } catch (e) {
      if (e instanceof InputError) return fail(400, e.message);
      throw e;
    }
    if (challengeOnly) return newChallenge(writeBind(b));
    const done = await rpc("admin_op_result", { p_op_id: b.opId });
    if (done) return reply(200, { data: done });
    if (!b.passkey && (typeof b.code !== "string" || !/^\d{6}$/.test(b.code))) return fail(400, "\u8BF7\u8F93\u5165 6 \u4F4D\u52A8\u6001\u7801");
    const bad = b.passkey ? await usePasskey(b.passkey, writeBind(b)) : await useTotp("op", 10, b.code);
    if (bad) return bad;
    if (b.op === "channel_refund") return channelRefund(b.opId, args);
    const r = b.op === "reply" ? await rpc("admin_reply_feedback", { p_actor: c.uid, p_op_id: b.opId, p_id: args.feedbackId, p_reply: args.reply }) : await rpc("admin_write", { p_actor: c.uid, p_op_id: b.opId, p_op: b.op, p_args: args });
    if (r?.ok !== true) {
      const reason = REASONS[String(r?.reason)];
      if (!reason) throw new Error(`admin_write: ${String(r?.reason)}`);
      return fail(409, reason);
    }
    const d = r.detail;
    const facts = [
      b.op !== "codes" && b.op !== "void" && `\u7528\u6237\uFF1A${r.email || "\uFF08\u65E0\u90AE\u7BB1\u8D26\u53F7\uFF09"}`,
      d.count && `\u6570\u91CF\uFF1A${d.count} \u4E2A`,
      d.days && `\u5929\u6570\uFF1A${d.days} \u5929`,
      b.op === "ban" && `\u65F6\u957F\uFF1A${args.days === null ? "\u957F\u671F" : `${args.days} \u5929`}`,
      d.cents && `\u91D1\u989D\uFF1A${(Number(d.cents) / 100).toFixed(2)} \u5143\uFF08\u53EA\u767B\u8BB0\uFF0C\u672A\u6253\u6B3E\uFF09`,
      args.orderId && `\u7F16\u53F7\uFF1A${args.orderId}`,
      args.reply ? `\u56DE\u4FE1\uFF1A${args.reply}` : `\u539F\u56E0 / \u7528\u9014\uFF1A${args.note}`
    ].filter(Boolean);
    await notify(`\u4E0E\u94FE\u540E\u53F0\u64CD\u4F5C\uFF1A${spec.title}`, [`\u540E\u53F0\u6267\u884C\u4E86\u300C${spec.title}\u300D\u3002`, ...facts].join("\n"));
    return reply(200, { data: r });
  }
  async function channelRefund(opId, args) {
    const begun = await rpc("admin_refund_begin", { p_op_id: opId, p_order_id: args.orderId, p_cents: args.cents, p_note: args.note });
    if (begun?.ok !== true) {
      const reason = REASONS[String(begun?.reason)];
      if (!reason) throw new Error(`admin_refund_begin: ${String(begun?.reason)}`);
      return fail(409, reason);
    }
    const no = String(begun.refund_no);
    const out = await ports.refund(no).catch((e) => {
      console.error("[admin-console] refund:", no, e instanceof Error ? e.message : "error");
      return { ok: false, error: "\u8FD8\u6CA1\u6709\u6536\u5230\u9000\u6B3E\u7ED3\u679C\uFF0C\u53EF\u80FD\u5DF2\u7ECF\u9000\u4E86\u3002\u8BF7\u8FC7\u534A\u5206\u949F\u518D\u786E\u8BA4\u4E00\u6B21\u6765\u6838\u5BF9\uFF0C\u4E0D\u4F1A\u91CD\u590D\u9000\u94B1", data: null };
    });
    const facts = [`\u91D1\u989D\uFF1A${(Number(args.cents) / 100).toFixed(2)} \u5143`, `\u8BA2\u5355\u53F7\uFF1A${args.orderId}`, `\u9000\u6B3E\u5355\u53F7\uFF1A${no}`, `\u539F\u56E0\uFF1A${args.note}`];
    if (!out.ok) {
      const error = out.error || "\u9000\u6B3E\u6CA1\u6709\u5B8C\u6210\uFF0C\u8BF7\u5230\u5546\u6237\u540E\u53F0\u6838\u5BF9";
      await notify("\u4E0E\u94FE\u540E\u53F0\u64CD\u4F5C\uFF1A\u539F\u8DEF\u9000\u6B3E\u6CA1\u6709\u5B8C\u6210", [`\u540E\u53F0\u53D1\u8D77\u4E86\u300C\u539F\u8DEF\u9000\u6B3E\u300D\uFF0C\u4F46\u6CA1\u6709\u5B8C\u6210\u786E\u8BA4\uFF1A${error}`, ...facts].join("\n"), REFUND_MAIL_MS);
      return fail(409, error);
    }
    await notify("\u4E0E\u94FE\u540E\u53F0\u64CD\u4F5C\uFF1A\u539F\u8DEF\u9000\u6B3E", ["\u540E\u53F0\u6267\u884C\u4E86\u300C\u539F\u8DEF\u9000\u6B3E\u300D\uFF0C\u6E20\u9053\u5DF2\u53D7\u7406\uFF0C\u6B3E\u9879\u9000\u56DE\u539F\u4ED8\u6B3E\u8D26\u6237\u3002", ...facts].join("\n"), REFUND_MAIL_MS);
    return reply(200, { data: out.data });
  }
  async function read(view, b) {
    const offset = b.offset === void 0 ? 0 : b.offset;
    const q = b.q === void 0 ? "" : b.q;
    const filter = b.filter === void 0 ? "all" : b.filter;
    if (typeof offset !== "number" || !Number.isInteger(offset) || offset < 0 || offset > 1e6 || typeof q !== "string" || q.length > 120 || !["all", "pro", "banned", "internal", "closed", "unfulfilled"].includes(String(filter))) {
      return fail(400, "\u53C2\u6570\u4E0D\u5BF9");
    }
    if (view === "feedback_image") {
      if (!UUID.test(q) || offset < 1 || offset > 3) return fail(400, "\u53C2\u6570\u4E0D\u5BF9");
      const img = await rpc("admin_feedback_image", { p_id: q, p_n: offset });
      return img ? reply(200, { data: img }) : fail(404, "\u622A\u56FE\u5DF2\u5220\u9664");
    }
    const data = view === "codes" ? await rpc("admin_codes", { p_offset: offset }) : view === "feedback" ? await rpc("admin_feedback", { p_offset: offset }) : view === "diag" ? await rpc("admin_diag", { p_uid: q }) : await rpc("admin_read", { p_view: view, p_q: q, p_filter: filter, p_offset: offset });
    if ((view === "user" || view === "diag") && !data) return fail(404, "\u627E\u4E0D\u5230\u8FD9\u4E2A\u7528\u6237");
    if (data === null || typeof data !== "object") throw new Error("admin_read: unexpected result");
    if (view === "diag") {
      const [devices, active] = await Promise.all([
        rpc("admin_devices", { p_uid: q }).catch(() => null),
        rpc("admin_active", { p_uid: q }).catch(() => null)
      ]);
      return reply(200, { data: { ...data, alerts: diagnose(data, now()), devices: summarizeDevices(devices), active } });
    }
    if (view === "user") {
      const refunds = await rpc("admin_refund_pending", { p_uid: q }).catch(() => null);
      return reply(200, { data: { ...data, refunds: Array.isArray(refunds) ? refunds : [] }, more: false });
    }
    if (view === "overview") {
      const [funnel, active] = await Promise.all([rpc("admin_funnel", {}).catch(() => null), rpc("admin_active", {}).catch(() => null)]);
      return reply(200, { data: { ...data, funnel, active }, more: false });
    }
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
      if (action === "login-challenge") return newChallenge("login");
      if (action === "passkey-login") return await passkeyLogin(req.body.passkey);
      const signedIn = (/* @__PURE__ */ new Map([
        ["write", () => write(req.body)],
        ["write-challenge", () => write(req.body, true)],
        ["passkeys", async () => reply(200, { data: await passkey("list"), rpId: new URL(c.origin).hostname })],
        ["passkey-add", () => addPasskey(req.body)],
        ["passkey-remove", () => removePasskey(req.body.id)]
      ])).get(action);
      if (signedIn || typeof action === "string" && VIEWS.has(action)) {
        if (!session) return reply(401, { error: "\u767B\u5F55\u5DF2\u8FC7\u671F", stage });
        return signedIn ? await signedIn() : await read(action, req.body);
      }
      return fail(404, "\u6CA1\u6709\u8FD9\u4E2A\u63A5\u53E3");
    } catch (e) {
      console.error("[admin-console]", String(action), e instanceof Error ? e.message : "error");
      return fail(503, "\u670D\u52A1\u6682\u65F6\u4E0D\u53EF\u7528\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5");
    }
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  InputError,
  TTL_SEC,
  base32Decode,
  createAdminHandler,
  createGatewayAuth,
  deviceName,
  diagnose,
  matchTotp,
  readAdminConfig,
  readPasskey,
  seal,
  sendAlerts,
  sendBillingAlerts,
  summarizeDevices,
  totpAt,
  unseal,
  verifyAssertion,
  verifyCbToken
});
