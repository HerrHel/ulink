// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/tier-gate.ts 生成，请勿手改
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

// cloudbase/_shared/tier-gate.ts
var tier_gate_exports = {};
__export(tier_gate_exports, {
  DEFAULT_UNVERIFIED_PER_MIN: () => DEFAULT_UNVERIFIED_PER_MIN,
  consumeBuckets: () => consumeBuckets,
  globalKey: () => globalKey,
  resolveIdentity: () => resolveIdentity,
  rpcConsume: () => rpcConsume,
  tierOf: () => tierOf
});
module.exports = __toCommonJS(tier_gate_exports);
var DEFAULT_UNVERIFIED_PER_MIN = 300;
function hasBearer(authHeader) {
  return typeof authHeader === "string" && /^Bearer\s+\S+/i.test(authHeader);
}
async function resolveIdentity(authHeader, deps) {
  if (!hasBearer(authHeader) || !deps.verify) return { ok: true, identity: { kind: "anon" } };
  try {
    const fast = await deps.verify(authHeader, { allowUserinfoFallback: false });
    if (fast.ok) return { ok: true, identity: { kind: "authed", uid: fast.uid } };
    const limit = deps.unverifiedPerMin ?? DEFAULT_UNVERIFIED_PER_MIN;
    if (limit > 0) {
      const allowed = await deps.consume(`${deps.fn}:global:unverified`, limit, 60);
      if (!allowed) return { ok: false, status: 429, error: "rate_limited" };
    }
    const full = await deps.verify(authHeader, {});
    if (full.ok) return { ok: true, identity: { kind: "authed", uid: full.uid } };
    return { ok: true, identity: { kind: "invalid", reason: full.reason } };
  } catch {
    return { ok: false, status: 503, error: "quota_unavailable" };
  }
}
function tierOf(identity) {
  return identity.kind === "authed" ? "authed" : "anon";
}
function globalKey(fn, tier, scope) {
  return scope ? `${fn}:global:${scope}:${tier}` : `${fn}:global:${tier}`;
}
async function consumeBuckets(consume, buckets) {
  try {
    for (const b of buckets) {
      if (!(b.limit > 0)) continue;
      const allowed = await consume(b.key, b.limit, b.windowSecs ?? 60);
      if (!allowed) return { ok: false, status: 429, error: "rate_limited" };
    }
    return { ok: true };
  } catch {
    return { ok: false, status: 503, error: "quota_unavailable" };
  }
}
function rpcConsume(db) {
  return async (key, limit, windowSecs) => {
    const r = await db.rpc("consume_rate_limit", { p_key: key, p_limit: limit, p_window_secs: windowSecs });
    if (r.error) throw new Error("consume_rate_limit failed");
    return r.data === true;
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  DEFAULT_UNVERIFIED_PER_MIN,
  consumeBuckets,
  globalKey,
  resolveIdentity,
  rpcConsume,
  tierOf
});
