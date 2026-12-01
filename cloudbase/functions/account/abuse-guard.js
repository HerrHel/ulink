// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/abuse-guard.ts 生成，请勿手改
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

// cloudbase/_shared/abuse-guard.ts
var abuse_guard_exports = {};
__export(abuse_guard_exports, {
  ABUSE_POLICY: () => ABUSE_POLICY,
  DIFFICULTY_CEILING: () => DIFFICULTY_CEILING,
  DIFFICULTY_TIERS: () => DIFFICULTY_TIERS,
  PASS_HEADER: () => PASS_HEADER,
  admitAnonPass: () => admitAnonPass,
  consumePass: () => consumePass,
  isPassScope: () => isPassScope,
  issuePassChallenge: () => issuePassChallenge,
  mintPass: () => mintPass,
  pickDifficulty: () => pickDifficulty,
  readAnonPassMode: () => readAnonPassMode,
  readPassSecrets: () => readPassSecrets,
  redeemPass: () => redeemPass,
  verifyPass: () => verifyPass
});
module.exports = __toCommonJS(abuse_guard_exports);
var import_node_crypto2 = require("node:crypto");

// cloudbase/_shared/pow.ts
var import_node_crypto = require("node:crypto");
var MIN_DIFFICULTY = 8;
var MAX_DIFFICULTY = 22;
var DEFAULT_DIFFICULTY = 15;
var DEFAULT_TTL_MS = 2 * 60 * 1e3;
function hmacSign(secret, payload) {
  return (0, import_node_crypto.createHmac)("sha256", String(secret)).update(payload, "utf8").digest("hex");
}
function leadingZeroBitsFromHex(hex) {
  let bits = 0;
  for (let i = 0; i < hex.length; i++) {
    const v = parseInt(hex[i], 16);
    if (Number.isNaN(v)) break;
    if (v === 0) {
      bits += 4;
      continue;
    }
    if (v < 2) bits += 3;
    else if (v < 4) bits += 2;
    else if (v < 8) bits += 1;
    break;
  }
  return bits;
}
function issuePowChallenge(secret, opts) {
  const o = opts || {};
  const difficulty = Math.min(MAX_DIFFICULTY, Math.max(MIN_DIFFICULTY, Number(o.difficulty) || DEFAULT_DIFFICULTY));
  const ttlMs = Number(o.ttlMs) > 0 ? Number(o.ttlMs) : DEFAULT_TTL_MS;
  const jti = (0, import_node_crypto.randomBytes)(8).toString("hex");
  const exp = Date.now() + ttlMs;
  const challenge = (0, import_node_crypto.randomBytes)(16).toString("hex");
  const signature = hmacSign(secret, `${challenge}.${difficulty}.${exp}.${jti}`);
  return { challenge, difficulty, exp, jti, signature };
}
function verifyPowSolution(secret, sol) {
  if (!sol || typeof sol !== "object") return false;
  const { challenge, difficulty, exp, jti, signature, nonce } = sol;
  if (typeof challenge !== "string" || !/^[a-f0-9]{16,64}$/.test(challenge)) return false;
  if (typeof signature !== "string" || !/^[a-f0-9]{64}$/.test(signature)) return false;
  if (typeof nonce !== "string" || !/^[0-9]{1,12}$/.test(nonce)) return false;
  const diff = Number(difficulty);
  if (!Number.isInteger(diff) || diff < MIN_DIFFICULTY || diff > MAX_DIFFICULTY) return false;
  const expN = Number(exp);
  if (!Number.isFinite(expN) || Date.now() > expN) return false;
  if (typeof jti !== "string" || !/^[a-f0-9]{8,32}$/.test(jti)) return false;
  const expected = hmacSign(secret, `${challenge}.${diff}.${expN}.${jti}`);
  const a = Buffer.from(expected, "hex");
  const b = Buffer.from(signature, "hex");
  if (a.length !== b.length || !(0, import_node_crypto.timingSafeEqual)(a, b)) return false;
  const digest = (0, import_node_crypto.createHash)("sha256").update(`${challenge}:${nonce}`, "utf8").digest("hex");
  return leadingZeroBitsFromHex(digest) >= diff;
}

// cloudbase/_shared/abuse-guard.ts
var PASS_HEADER = "x-ulink-pass";
var ABUSE_POLICY = Object.freeze({
  "check-link": { q: 20, ttlSec: 30 * 60 },
  "extract-video": { q: 5, ttlSec: 30 * 60 },
  // 分享密码门：免费尝试用完后每次提交都要带通行证；一张只能试 3 次，爆破成本随解题线性上升
  "share-pass": { q: 3, ttlSec: 10 * 60 }
});
function isPassScope(scope) {
  return typeof scope === "string" && Object.prototype.hasOwnProperty.call(ABUSE_POLICY, scope);
}
var MIN_SECRET_LEN = 32;
function readPassSecrets(env) {
  const current = (env.ABUSE_PASS_SECRET || "").trim();
  if (current.length < MIN_SECRET_LEN) return null;
  const prev = (env.ABUSE_PASS_SECRET_PREV || "").trim();
  return { current, verify: prev.length >= MIN_SECRET_LEN ? [current, prev] : [current] };
}
function derive(secret, purpose) {
  return (0, import_node_crypto2.createHmac)("sha256", secret).update(purpose, "utf8").digest("hex");
}
var powKey = (secret, scope) => derive(secret, `pow:${scope}`);
var passKey = (secret) => derive(secret, "pass:v1");
var DIFFICULTY_TIERS = [
  { perMin: 300, difficulty: 14 },
  { perMin: 1200, difficulty: 17 },
  { perMin: 3e3, difficulty: 19 }
];
var DIFFICULTY_CEILING = 21;
async function pickDifficulty(consume, scope) {
  for (let i = 0; i < DIFFICULTY_TIERS.length; i++) {
    const t = DIFFICULTY_TIERS[i];
    if (await consume(`pass-issue:${scope}:t${i}`, t.perMin, 60)) return t.difficulty;
  }
  return DIFFICULTY_CEILING;
}
var CHALLENGE_TTL_MS = 2 * 60 * 1e3;
function issuePassChallenge(secrets, scope, difficulty) {
  return issuePowChallenge(powKey(secrets.current, scope), { difficulty, ttlMs: CHALLENGE_TTL_MS });
}
function b64url(s) {
  return Buffer.from(s, "utf8").toString("base64url");
}
function signPass(secret, body) {
  return (0, import_node_crypto2.createHmac)("sha256", passKey(secret)).update(`v1.${body}`, "utf8").digest("hex");
}
function mintPass(secrets, scope, nowMs = Date.now()) {
  const policy = ABUSE_POLICY[scope];
  const iat = Math.floor(nowMs / 1e3);
  const claims = {
    sid: (0, import_node_crypto2.randomBytes)(16).toString("hex"),
    scope,
    iat,
    exp: iat + policy.ttlSec,
    q: policy.q
  };
  const body = b64url(JSON.stringify(claims));
  return { pass: `v1.${body}.${signPass(secrets.current, body)}`, claims };
}
function verifyPass(secrets, token, scope, nowMs = Date.now()) {
  if (typeof token !== "string" || token.length > 512) return { ok: false, reason: "malformed" };
  const m = /^v1\.([A-Za-z0-9_-]+)\.([a-f0-9]{64})$/.exec(token);
  if (!m) return { ok: false, reason: "malformed" };
  const [, body, sig] = m;
  const given = Buffer.from(sig, "hex");
  const signedOk = secrets.verify.some((s) => {
    const expected = Buffer.from(signPass(s, body), "hex");
    return expected.length === given.length && (0, import_node_crypto2.timingSafeEqual)(expected, given);
  });
  if (!signedOk) return { ok: false, reason: "bad_signature" };
  let claims;
  try {
    claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "malformed" };
  }
  if (!claims || typeof claims.sid !== "string" || !/^[a-f0-9]{32}$/.test(claims.sid) || typeof claims.scope !== "string" || !Number.isInteger(claims.exp) || !Number.isInteger(claims.q) || claims.q <= 0) {
    return { ok: false, reason: "malformed" };
  }
  if (claims.scope !== scope) return { ok: false, reason: "scope_mismatch" };
  if (Math.floor(nowMs / 1e3) >= claims.exp) return { ok: false, reason: "expired" };
  return { ok: true, claims };
}
async function consumePass(consume, claims, nowMs = Date.now()) {
  const remaining = Math.max(1, claims.exp - Math.floor(nowMs / 1e3));
  return consume(`pass:${claims.scope}:${claims.sid}`, claims.q, remaining + 60);
}
async function redeemPass(secrets, scope, solution, consume, nowMs = Date.now()) {
  if (!isPassScope(scope)) return { ok: false, status: 400, error: "invalid_scope" };
  const valid = secrets.verify.some((s) => verifyPowSolution(powKey(s, scope), solution));
  if (!valid) return { ok: false, status: 400, error: "pow_invalid" };
  const jti = String(solution.jti);
  try {
    const fresh = await consume(`pow-jti:${scope}:${jti}`, 1, Math.ceil(CHALLENGE_TTL_MS / 1e3) + 60);
    if (!fresh) return { ok: false, status: 409, error: "pow_replayed" };
  } catch {
    return { ok: false, status: 503, error: "quota_unavailable" };
  }
  const { pass, claims } = mintPass(secrets, scope, nowMs);
  return { ok: true, pass, exp: claims.exp, q: claims.q };
}
function readAnonPassMode(raw) {
  const v = (raw || "").trim().toLowerCase();
  return v === "off" || v === "required" ? v : "optional";
}
async function admitAnonPass(header, opts) {
  if (opts.mode === "off") return { kind: "legacy" };
  const token = Array.isArray(header) ? header[0] : header;
  const present = typeof token === "string" && token.trim() !== "";
  if (!opts.secrets) {
    return opts.mode === "required" ? { kind: "reject", status: 503, error: "pass_unavailable" } : { kind: "legacy" };
  }
  if (!present) {
    return opts.mode === "required" ? { kind: "reject", status: 428, error: "pass_required" } : { kind: "legacy" };
  }
  const v = verifyPass(opts.secrets, token.trim(), opts.scope, opts.nowMs);
  if (!v.ok) return { kind: "reject", status: 428, error: "pass_invalid" };
  try {
    const allowed = await consumePass(opts.consume, v.claims, opts.nowMs);
    if (!allowed) return { kind: "reject", status: 429, error: "pass_exhausted" };
  } catch {
    return { kind: "reject", status: 503, error: "quota_unavailable" };
  }
  return { kind: "pass", claims: v.claims };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  ABUSE_POLICY,
  DIFFICULTY_CEILING,
  DIFFICULTY_TIERS,
  PASS_HEADER,
  admitAnonPass,
  consumePass,
  isPassScope,
  issuePassChallenge,
  mintPass,
  pickDifficulty,
  readAnonPassMode,
  readPassSecrets,
  redeemPass,
  verifyPass
});
