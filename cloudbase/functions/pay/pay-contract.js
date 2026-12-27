// 本文件由 scripts/build-fn-assets.mjs 从 src/contracts/pay.ts 生成，请勿手改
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

// src/contracts/pay.ts
var pay_exports = {};
__export(pay_exports, {
  PAY_ACTIONS: () => PAY_ACTIONS,
  PAY_CHANNELS: () => PAY_CHANNELS,
  PAY_ORDER_STATUSES: () => PAY_ORDER_STATUSES,
  PAY_SERVER_ERRORS: () => PAY_SERVER_ERRORS,
  isAlipayEmbedUrl: () => isAlipayEmbedUrl,
  isPayAction: () => isPayAction,
  isPayChannel: () => isPayChannel,
  normalizeOrder: () => normalizeOrder,
  parseCreateOrderRequest: () => parseCreateOrderRequest,
  parseStatusRequest: () => parseStatusRequest,
  toPaymentError: () => toPaymentError
});
module.exports = __toCommonJS(pay_exports);
var PAY_ACTIONS = ["create", "status", "plans", "transactions", "orders"];
function isPayAction(v) {
  return typeof v === "string" && PAY_ACTIONS.includes(v);
}
var PAY_CHANNELS = ["wechat", "alipay"];
var PAY_ORDER_STATUSES = ["pending", "paid", "failed", "refunded"];
var PAY_SERVER_ERRORS = [
  "unauthorized",
  "invalid_params",
  "channel_not_configured",
  "rate_limited",
  "temporarily_unavailable",
  "create_failed",
  "plan_not_found",
  "plan_not_payable",
  "already_permanent",
  "account_banned",
  "order_not_found",
  "order_attach_failed",
  "channel_error",
  "not_configured",
  "origin_not_allowed",
  "method_not_allowed",
  "invalid_json",
  "body_too_large",
  "unknown_action",
  "internal_error"
];
function isAlipayEmbedUrl(url) {
  return !!url && url.startsWith("https://openapi.alipay.com/gateway.do?") && url.includes("qr_pay_mode");
}
function isPayChannel(v) {
  return typeof v === "string" && PAY_CHANNELS.includes(v);
}
function isOrderStatus(v) {
  return typeof v === "string" && PAY_ORDER_STATUSES.includes(v);
}
function normalizeOrder(raw) {
  if (!raw?.orderId) return null;
  return {
    orderId: raw.orderId,
    planId: raw.planId || "",
    amountCents: typeof raw.amountCents === "number" ? raw.amountCents : 0,
    channel: raw.channel === "alipay" ? "alipay" : "wechat",
    // 未知状态按 pending 处理：前端只在 paid 时发货提示，宁可多轮询一次也不误判成功/失败
    status: isOrderStatus(raw.status) ? raw.status : "pending",
    qrCode: raw.qrCode ?? null,
    payUrl: raw.payUrl ?? null,
    expiresAt: raw.expiresAt ?? null
  };
}
function toPaymentError(code, status) {
  if (status === 401 || code === "unauthorized") return "unauthorized";
  if (status === 429 || code === "rate_limited") return "rate_limited";
  switch (code) {
    case "channel_not_configured":
    case "not_configured":
    case "plan_not_payable":
    case "already_permanent":
    case "account_banned":
    case "plan_not_found":
    case "order_not_found":
    case "channel_error":
    case "temporarily_unavailable":
      return code;
    case "order_attach_failed":
      return "temporarily_unavailable";
    case "invalid_params":
    case "create_failed":
    case "unknown_action":
    case "invalid_json":
    case "body_too_large":
    case "internal_error":
    case "origin_not_allowed":
    case "method_not_allowed":
      return "unknown";
  }
  if (status === 502) return "channel_error";
  if (status === 503) return "temporarily_unavailable";
  if (status >= 500) return "unknown";
  return "network";
}
function parseCreateOrderRequest(body) {
  const planId = typeof body.planId === "string" ? body.planId.trim() : "";
  const channel = typeof body.channel === "string" ? body.channel.trim() : "";
  if (!planId || !isPayChannel(channel)) return { ok: false, error: "invalid_params" };
  return {
    ok: true,
    value: {
      planId,
      channel,
      isMobile: Boolean(body.isMobile),
      returnUrl: typeof body.returnUrl === "string" ? body.returnUrl : void 0
    }
  };
}
function parseStatusRequest(body) {
  const orderId = typeof body.orderId === "string" ? body.orderId.trim() : "";
  if (!orderId) return { ok: false, error: "invalid_params" };
  return { ok: true, value: { orderId, sync: body.sync === true } };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  PAY_ACTIONS,
  PAY_CHANNELS,
  PAY_ORDER_STATUSES,
  PAY_SERVER_ERRORS,
  isAlipayEmbedUrl,
  isPayAction,
  isPayChannel,
  normalizeOrder,
  parseCreateOrderRequest,
  parseStatusRequest,
  toPaymentError
});
