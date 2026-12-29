// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/ban-check.ts 生成，请勿手改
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

// cloudbase/_shared/ban-check.ts
var ban_check_exports = {};
__export(ban_check_exports, {
  checkNotBanned: () => checkNotBanned
});
module.exports = __toCommonJS(ban_check_exports);
async function checkNotBanned(db, uid) {
  let error;
  try {
    error = (await db.rpc("fn_assert_not_banned", { p_uid: uid })).error;
  } catch (e) {
    error = e;
  }
  if (!error) return { ok: true };
  const message = String(error.message || error);
  if (message.includes("account_banned")) return { ok: false, status: 403, error: "account_banned" };
  console.error("[ban-check] failed (fail-closed):", message);
  return { ok: false, status: 503, error: "quota_unavailable" };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  checkNotBanned
});
