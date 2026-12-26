// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/internal-call.ts 生成，请勿手改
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

// cloudbase/_shared/internal-call.ts
var internal_call_exports = {};
__export(internal_call_exports, {
  INTERNAL_HEADER: () => INTERNAL_HEADER,
  signInternal: () => signInternal,
  verifyInternal: () => verifyInternal
});
module.exports = __toCommonJS(internal_call_exports);
var import_node_crypto = require("node:crypto");
var INTERNAL_HEADER = "x-ulink-internal";
var TTL_MS = 5 * 6e4;
var mac = (secret, purpose, ts) => (0, import_node_crypto.createHmac)("sha256", secret).update(`ulink-internal:v1:${purpose}:${ts}`).digest();
function signInternal(secret, purpose, nowMs = Date.now()) {
  if (!secret) throw new Error("internal_secret_missing");
  return `${nowMs}.${mac(secret, purpose, String(nowMs)).toString("hex")}`;
}
function verifyInternal(secret, purpose, header, nowMs = Date.now()) {
  const m = typeof header === "string" ? /^(\d{13})\.([0-9a-f]{64})$/.exec(header) : null;
  if (!secret || !m || Math.abs(nowMs - Number(m[1])) > TTL_MS) return false;
  return (0, import_node_crypto.timingSafeEqual)(Buffer.from(m[2], "hex"), mac(secret, purpose, m[1]));
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  INTERNAL_HEADER,
  signInternal,
  verifyInternal
});
