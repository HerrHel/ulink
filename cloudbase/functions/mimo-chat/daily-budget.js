// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/daily-budget.ts 生成，请勿手改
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

// cloudbase/_shared/daily-budget.ts
var daily_budget_exports = {};
__export(daily_budget_exports, {
  BUDGET_EXHAUSTED_BODY: () => BUDGET_EXHAUSTED_BODY,
  consumeDailyBudget: () => consumeDailyBudget,
  readDailyBudget: () => readDailyBudget,
  shanghaiDay: () => shanghaiDay
});
module.exports = __toCommonJS(daily_budget_exports);
var BUDGET_WINDOW_SECS = 9e4;
function shanghaiDay(now = Date.now()) {
  return new Date(now + 8 * 3600 * 1e3).toISOString().slice(0, 10);
}
function readDailyBudget(raw, fallback) {
  if (raw === void 0 || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(0, Math.floor(n));
}
async function consumeDailyBudget(db, fn, limit, now = Date.now()) {
  if (!(limit > 0)) return "ok";
  const day = shanghaiDay(now);
  try {
    const r = await db.rpc("consume_rate_limit", {
      p_key: `${fn}:budget:${day}`,
      p_limit: limit,
      p_window_secs: BUDGET_WINDOW_SECS
    });
    if (r.error) return "error";
    if (r.data === true) return "ok";
  } catch {
    return "error";
  }
  await alertOncePerDay(db, fn, limit, day);
  return "exhausted";
}
async function alertOncePerDay(db, fn, limit, day) {
  try {
    const first = await db.rpc("consume_rate_limit", {
      p_key: `${fn}:budget-alert:${day}`,
      p_limit: 1,
      p_window_secs: BUDGET_WINDOW_SECS
    });
    if (first.error || first.data !== true || !db.from) return;
    await db.from("error_logs").insert({
      user_id: null,
      message: `[budget] ${fn} \u4ECA\u65E5\u5168\u5C40\u9884\u7B97 ${limit} \u5DF2\u7528\u5C3D\uFF08${day}\uFF09\uFF0C\u5F53\u5929\u5176\u4F59\u8BF7\u6C42\u8FD4\u56DE 503 budget_exhausted`,
      stack: null,
      component: "budget",
      url: null,
      user_agent: null,
      ip_hash: null
    });
  } catch {
  }
}
var BUDGET_EXHAUSTED_BODY = Object.freeze({
  error: "budget_exhausted",
  message: "\u4ECA\u5929\u7684\u670D\u52A1\u7528\u91CF\u5DF2\u8FBE\u4E0A\u9650\uFF0C\u8BF7\u660E\u5929\u518D\u8BD5"
});
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  BUDGET_EXHAUSTED_BODY,
  consumeDailyBudget,
  readDailyBudget,
  shanghaiDay
});
