// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/turn-billing.ts 生成，请勿手改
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

// cloudbase/_shared/turn-billing.ts
var turn_billing_exports = {};
__export(turn_billing_exports, {
  MAX_REQUESTS_PER_TURN: () => MAX_REQUESTS_PER_TURN,
  sanitizeTurnId: () => sanitizeTurnId
});
module.exports = __toCommonJS(turn_billing_exports);
var MAX_REQUESTS_PER_TURN = 12;
var TURN_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
function sanitizeTurnId(raw) {
  const s = Array.isArray(raw) ? raw[0] : raw;
  return typeof s === "string" && TURN_ID_RE.test(s) ? s : null;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  MAX_REQUESTS_PER_TURN,
  sanitizeTurnId
});
