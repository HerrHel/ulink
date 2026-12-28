// 本文件由 scripts/build-fn-assets.mjs 从 functions/_lib/probe-sign.ts 生成，请勿手改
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

// functions/_lib/probe-sign.ts
var probe_sign_exports = {};
__export(probe_sign_exports, {
  PROBE_SECRET_MIN_LEN: () => PROBE_SECRET_MIN_LEN,
  PROBE_SIG_MAX_SKEW_MS: () => PROBE_SIG_MAX_SKEW_MS,
  buildSignedProbeUrl: () => buildSignedProbeUrl,
  buildSignedReadUrl: () => buildSignedReadUrl,
  isProbeSecretUsable: () => isProbeSecretUsable,
  readSignPayload: () => readSignPayload,
  signProbe: () => signProbe,
  verifyProbeSignature: () => verifyProbeSignature
});
module.exports = __toCommonJS(probe_sign_exports);
var PROBE_SIG_MAX_SKEW_MS = 6e4;
var PROBE_SECRET_MIN_LEN = 32;
var enc = new TextEncoder();
function toHex(buf) {
  const b = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, "0");
  return s;
}
async function hmacHex(secret, payload) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return toHex(await crypto.subtle.sign("HMAC", key, enc.encode(payload)));
}
function safeEqualHex(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function isProbeSecretUsable(secret) {
  return typeof secret === "string" && secret.trim().length >= PROBE_SECRET_MIN_LEN;
}
async function signProbe(secret, ts, url) {
  return hmacHex(secret, `${ts}
${url}`);
}
async function buildSignedProbeUrl(endpoint, secret, url, now = Date.now()) {
  const sig = await signProbe(secret, now, url);
  const q = new URLSearchParams({ url, ts: String(now), sig });
  return `${endpoint}?${q.toString()}`;
}
async function verifyProbeSignature(secret, url, tsRaw, sig, now = Date.now()) {
  if (!isProbeSecretUsable(secret)) return "not_configured";
  if (!tsRaw || !sig || !/^[0-9]{10,16}$/.test(tsRaw) || !/^[a-f0-9]{64}$/.test(sig)) return "missing";
  const ts = Number(tsRaw);
  if (!Number.isFinite(ts) || Math.abs(now - ts) > PROBE_SIG_MAX_SKEW_MS) return "expired";
  const expected = await signProbe(secret, ts, url);
  return safeEqualHex(expected, sig) ? null : "bad_signature";
}
function readSignPayload(url) {
  return `read:${url}`;
}
async function buildSignedReadUrl(endpoint, secret, url, now = Date.now()) {
  const sig = await signProbe(secret, now, readSignPayload(url));
  const q = new URLSearchParams({ url, ts: String(now), sig });
  return `${endpoint}?${q.toString()}`;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  PROBE_SECRET_MIN_LEN,
  PROBE_SIG_MAX_SKEW_MS,
  buildSignedProbeUrl,
  buildSignedReadUrl,
  isProbeSecretUsable,
  readSignPayload,
  signProbe,
  verifyProbeSignature
});
