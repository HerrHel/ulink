// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/pow.ts 生成，请勿手改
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

// cloudbase/_shared/pow.ts
var pow_exports = {};
__export(pow_exports, {
  DEFAULT_DIFFICULTY: () => DEFAULT_DIFFICULTY,
  MAX_DIFFICULTY: () => MAX_DIFFICULTY,
  MIN_DIFFICULTY: () => MIN_DIFFICULTY,
  issuePowChallenge: () => issuePowChallenge,
  leadingZeroBitsFromHex: () => leadingZeroBitsFromHex,
  verifyPowSolution: () => verifyPowSolution
});
module.exports = __toCommonJS(pow_exports);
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
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DEFAULT_DIFFICULTY,
  MAX_DIFFICULTY,
  MIN_DIFFICULTY,
  issuePowChallenge,
  leadingZeroBitsFromHex,
  verifyPowSolution
});
