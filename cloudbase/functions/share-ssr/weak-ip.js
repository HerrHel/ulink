// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/weak-ip.ts 生成，请勿手改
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

// cloudbase/_shared/weak-ip.ts
var weak_ip_exports = {};
__export(weak_ip_exports, {
  weakClientIp: () => weakClientIp,
  weakIpHash: () => weakIpHash
});
module.exports = __toCommonJS(weak_ip_exports);
var import_node_crypto = require("node:crypto");
function header(req, name) {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] || "" : v || "";
}
function weakClientIp(req) {
  const real = header(req, "x-real-ip").trim();
  if (real) return real;
  const hops = header(req, "x-forwarded-for").split(",").map((s) => s.trim()).filter(Boolean);
  if (hops.length) return hops[hops.length - 1];
  return header(req, "cf-connecting-ip") || req.socket?.remoteAddress || "unknown";
}
function weakIpHash(req, salt) {
  return (0, import_node_crypto.createHash)("sha256").update(weakClientIp(req) + "|" + salt, "utf8").digest("hex");
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  weakClientIp,
  weakIpHash
});
