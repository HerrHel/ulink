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
  MAX_ENTRIES: () => MAX_ENTRIES,
  MAX_REQUESTS_PER_TURN: () => MAX_REQUESTS_PER_TURN,
  TURN_TTL_MS: () => TURN_TTL_MS,
  TurnBillingLedger: () => TurnBillingLedger,
  sanitizeTurnId: () => sanitizeTurnId
});
module.exports = __toCommonJS(turn_billing_exports);
var MAX_REQUESTS_PER_TURN = 6;
var TURN_TTL_MS = 10 * 60 * 1e3;
var MAX_ENTRIES = 5e3;
var TURN_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
function sanitizeTurnId(raw) {
  const s = Array.isArray(raw) ? raw[0] : raw;
  return typeof s === "string" && TURN_ID_RE.test(s) ? s : null;
}
var TurnBillingLedger = class {
  constructor(now = Date.now) {
    this.now = now;
  }
  now;
  entries = /* @__PURE__ */ new Map();
  key(uid, turnId) {
    return `${uid}:${turnId}`;
  }
  /**
   * 本请求是否已被同一次提问的先前扣费覆盖。覆盖时计一次使用并返回首个请求的档位；
   * 过期或超过上限返回 null（调用方照常扣费后再 register）。
   */
  claim(uid, turnId) {
    if (!uid || !turnId) return null;
    const k = this.key(uid, turnId);
    const e = this.entries.get(k);
    if (!e) return null;
    if (this.now() - e.at > TURN_TTL_MS || e.used >= MAX_REQUESTS_PER_TURN) {
      this.entries.delete(k);
      return null;
    }
    e.used += 1;
    return { trial: e.trial };
  }
  /** 扣费成功后登记（本次请求算第 1 个） */
  register(uid, turnId, trial) {
    if (!uid || !turnId) return;
    if (this.entries.size >= MAX_ENTRIES) {
      const oldest = this.entries.keys().next().value;
      if (oldest !== void 0) this.entries.delete(oldest);
    }
    this.entries.set(this.key(uid, turnId), { at: this.now(), used: 1, trial });
  }
  /** 扣费请求失败退还次数时撤销登记，下一个请求重新扣 */
  revoke(uid, turnId) {
    if (!uid || !turnId) return;
    this.entries.delete(this.key(uid, turnId));
  }
  get size() {
    return this.entries.size;
  }
};
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  MAX_ENTRIES,
  MAX_REQUESTS_PER_TURN,
  TURN_TTL_MS,
  TurnBillingLedger,
  sanitizeTurnId
});
