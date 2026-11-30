// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/http-kit.ts 生成，请勿手改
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

// cloudbase/_shared/http-kit.ts
var http_kit_exports = {};
__export(http_kit_exports, {
  bodyErrorCode: () => bodyErrorCode,
  consumeRateLimit: () => consumeRateLimit,
  createCorsPolicy: () => createCorsPolicy,
  parseAllowedOrigins: () => parseAllowedOrigins,
  readJsonBody: () => readJsonBody,
  readRawBody: () => readRawBody,
  sendJson: () => sendJson
});
module.exports = __toCommonJS(http_kit_exports);
function parseAllowedOrigins(raw, fallback = []) {
  const list = (raw || "").split(",").map((s) => s.trim()).filter(Boolean);
  return list.length ? list : [...fallback];
}
function createCorsPolicy(opts) {
  const allowed = [...opts.allowedOrigins];
  const methods = opts.methods || "POST, OPTIONS";
  const allowHeaders = opts.allowHeaders || "authorization, content-type, apikey, x-client-info";
  function isOriginAllowed(origin) {
    if (!origin) return true;
    if (allowed.length === 0) return false;
    return allowed.includes(origin);
  }
  function headersFor(origin) {
    const h = {
      "Access-Control-Allow-Headers": allowHeaders,
      "Access-Control-Allow-Methods": methods,
      Vary: "Origin"
    };
    if (opts.maxAgeSec !== void 0) h["Access-Control-Max-Age"] = String(opts.maxAgeSec);
    if (origin && isOriginAllowed(origin)) h["Access-Control-Allow-Origin"] = origin;
    return h;
  }
  return { isOriginAllowed, headersFor };
}
function sendJson(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body),
    "Cache-Control": "no-store",
    ...extra
  });
  res.end(body);
}
function readRawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("too_large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}
async function readJsonBody(req, limit) {
  const raw = await readRawBody(req, limit);
  try {
    const parsed = JSON.parse(raw || "{}");
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("not_object");
    return parsed;
  } catch {
    throw new Error("invalid_json");
  }
}
function bodyErrorCode(e) {
  return e instanceof Error && e.message === "too_large" ? "body_too_large" : "invalid_json";
}
async function consumeRateLimit(db, key, limit, windowSecs, onError) {
  try {
    const r = await db.rpc("consume_rate_limit", { p_key: key, p_limit: limit, p_window_secs: windowSecs });
    if (r.error) {
      onError?.(r.error);
      return "error";
    }
    return r.data === true ? "ok" : "limited";
  } catch (e) {
    onError?.(e);
    return "error";
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  bodyErrorCode,
  consumeRateLimit,
  createCorsPolicy,
  parseAllowedOrigins,
  readJsonBody,
  readRawBody,
  sendJson
});
