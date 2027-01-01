// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/chat-failure.ts 生成，请勿手改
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

// cloudbase/_shared/chat-failure.ts
var chat_failure_exports = {};
__export(chat_failure_exports, {
  allowFailureLog: () => allowFailureLog,
  anonymousId: () => anonymousId,
  describeFailure: () => describeFailure,
  recordFailure: () => recordFailure
});
module.exports = __toCommonJS(chat_failure_exports);
var import_node_crypto = require("node:crypto");
var EXPECTED = /* @__PURE__ */ new Set(["login_required", "account_banned", "ai_trial_exhausted", "quota_exceeded", "daily_quota_exceeded", "budget_exhausted"]);
var REASONS = {
  client_disconnect: "\u7528\u6237\u505C\u6B62\u6216\u7F51\u7EDC\u65AD\u5F00",
  aborted_by_client: "\u7528\u6237\u505C\u6B62\u6216\u7F51\u7EDC\u65AD\u5F00",
  rate_limited: "\u4E00\u5206\u949F\u5185\u8BF7\u6C42\u592A\u591A",
  rate_limit_rpc_failed: "\u6570\u636E\u5E93\u8BF7\u6C42\u5931\u8D25",
  ai_access_rpc_failed: "\u6570\u636E\u5E93\u8BF7\u6C42\u5931\u8D25",
  ai_access_exception: "\u6570\u636E\u5E93\u8BF7\u6C42\u5931\u8D25",
  reserve_rpc_failed: "\u6570\u636E\u5E93\u8BF7\u6C42\u5931\u8D25",
  reserve_exception: "\u6570\u636E\u5E93\u8BF7\u6C42\u5931\u8D25",
  upstream_non_2xx: "\u6A21\u578B\u670D\u52A1\u62D2\u7EDD",
  upstream_timeout: "\u6A21\u578B\u670D\u52A1\u8D85\u65F6",
  upstream_stream_error: "\u6A21\u578B\u670D\u52A1\u4E2D\u65AD"
};
function describeFailure(o) {
  const aborted = o.clientAborted;
  if (aborted ? o.outChars > 0 : o.status < 400) return null;
  const kind = aborted ? "client_disconnect" : o.errorKind || `http_${o.status}`;
  if (EXPECTED.has(kind)) return null;
  const reason = Object.hasOwn(REASONS, kind) ? REASONS[kind] : "\u8BF7\u6C42\u88AB\u62D2";
  return {
    message: `[AI] \u6CA1\u6709\u5B8C\u6210\uFF1A${reason}\uFF08${kind}\uFF09\uFF0C\u505C\u5728\u300C${o.stage}\u300D`.slice(0, 300),
    detail: `\u8017\u65F6 ${Math.round(o.elapsedMs)} \u6BEB\u79D2\uFF0C\u72B6\u6001\u7801 ${o.status}\uFF0C${o.upstreamStatus ? `\u6A21\u578B\u670D\u52A1 ${o.upstreamStatus}\uFF0C` : ""}\u5DF2\u8F93\u51FA ${o.outChars} \u5B57`
  };
}
var WINDOW_MS = 10 * 6e4;
var MAX_PER_WINDOW = 10;
var MAX_USERS = 500;
var recent = /* @__PURE__ */ new Map();
function allowFailureLog(uid, now = Date.now()) {
  const hit = recent.get(uid);
  if (hit && now - hit.since < WINDOW_MS) return ++hit.n <= MAX_PER_WINDOW;
  if (recent.size >= MAX_USERS) recent.clear();
  recent.set(uid, { since: now, n: 1 });
  return true;
}
var anonymousId = (uid) => "anon:" + (0, import_node_crypto.createHash)("sha256").update("ai-chat-failure:" + uid).digest("hex").slice(0, 16);
async function recordFailure(db, uid, outcome) {
  const f = describeFailure(outcome);
  if (!f || !allowFailureLog(uid)) return false;
  try {
    const r = await db.from("error_logs").insert({
      user_id: anonymousId(uid),
      message: f.message,
      stack: f.detail,
      component: "ai-chat",
      url: null,
      user_agent: null,
      ip_hash: null
    });
    return !r.error;
  } catch {
    return false;
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  allowFailureLog,
  anonymousId,
  describeFailure,
  recordFailure
});
