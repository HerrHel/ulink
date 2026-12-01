// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/mimo-guard.ts 生成，请勿手改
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

// cloudbase/_shared/mimo-guard.ts
var mimo_guard_exports = {};
__export(mimo_guard_exports, {
  MAX_MESSAGES_DEFAULT: () => MAX_MESSAGES_DEFAULT,
  MAX_MESSAGE_CHARS_DEFAULT: () => MAX_MESSAGE_CHARS_DEFAULT,
  MAX_TOOLS_CHARS_DEFAULT: () => MAX_TOOLS_CHARS_DEFAULT,
  MAX_TOTAL_CHARS_DEFAULT: () => MAX_TOTAL_CHARS_DEFAULT,
  buildCorsHeaders: () => buildCorsHeaders,
  imageStats: () => imageStats,
  isOriginAllowed: () => isOriginAllowed,
  mediaStats: () => mediaStats,
  textLength: () => textLength,
  validateChatBody: () => validateChatBody
});
module.exports = __toCommonJS(mimo_guard_exports);
var MAX_MESSAGES_DEFAULT = 40;
var MAX_MESSAGE_CHARS_DEFAULT = 4e3;
var MAX_TOTAL_CHARS_DEFAULT = 12e4;
var MAX_TOOLS_CHARS_DEFAULT = 3e4;
var ALLOWED_ROLES = /* @__PURE__ */ new Set(["system", "user", "assistant", "tool"]);
var ALLOWED_TOOL_CHOICES = /* @__PURE__ */ new Set(["auto", "none", "required"]);
var MODEL_NAME_RE = /^[a-zA-Z0-9._-]{1,64}$/;
function textLength(value) {
  if (typeof value === "string") return value.length;
  if (Array.isArray(value)) return value.reduce((n, item) => n + textLength(item), 0);
  if (value && typeof value === "object") {
    const obj = value;
    if (obj.type === "image_url" || obj.type === "image") return 0;
    if (obj.type === "video_url" || obj.type === "input_audio" || obj.type === "audio_url") return 0;
    return Object.values(obj).reduce((n, item) => n + textLength(item), 0);
  }
  return 0;
}
function imageStats(value) {
  let inlineCount = 0;
  let remoteCount = 0;
  let inlineChars = 0;
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const obj = node;
    if (obj.type === "image_url" || obj.type === "image") {
      const image = obj.image_url || obj.image;
      const url = image && typeof image.url === "string" ? image.url : "";
      if (url.startsWith("data:")) {
        inlineCount += 1;
        inlineChars += url.length;
      } else if (/^https?:\/\//i.test(url)) {
        remoteCount += 1;
      }
      return;
    }
    for (const item of Object.values(obj)) visit(item);
  };
  visit(value);
  return { inlineCount, remoteCount, inlineChars };
}
function mediaStats(value) {
  let video = 0;
  let audio = 0;
  let chars = 0;
  const audioUrls = [];
  const visit = (node) => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    const obj = node;
    if (obj.type === "video_url") {
      video += 1;
      return;
    }
    if (obj.type === "input_audio" || obj.type === "audio_url") {
      const a = obj.input_audio || obj.audio_url;
      audio += 1;
      const data = a && typeof a.data === "string" ? a.data : "";
      const url = a && typeof a.url === "string" ? a.url : "";
      chars += data.length;
      if (url) audioUrls.push(url);
      return;
    }
    for (const item of Object.values(obj)) visit(item);
  };
  visit(value);
  return { video, audio, chars, audioUrls, audioInlineBytes: chars };
}
function validateChatBody(body, opts) {
  const maxMessages = opts.maxMessages ?? MAX_MESSAGES_DEFAULT;
  const maxMessageChars = opts.maxMessageChars ?? MAX_MESSAGE_CHARS_DEFAULT;
  const maxTotalChars = opts.maxTotalChars ?? MAX_TOTAL_CHARS_DEFAULT;
  const maxToolsChars = opts.maxToolsChars ?? MAX_TOOLS_CHARS_DEFAULT;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, status: 400, error: "Invalid request body" };
  }
  const b = body;
  const allowed = /* @__PURE__ */ new Set([opts.defaultModel, ...opts.allowedModels]);
  let model = opts.defaultModel;
  if (b.model !== void 0) {
    if (typeof b.model !== "string" || !MODEL_NAME_RE.test(b.model) || !allowed.has(b.model)) {
      return { ok: false, status: 400, error: "Model not allowed" };
    }
    model = b.model;
  }
  if (!Array.isArray(b.messages) || b.messages.length === 0) {
    return { ok: false, status: 400, error: "messages must be a non-empty array" };
  }
  if (b.messages.length > maxMessages) {
    return { ok: false, status: 413, error: `Too many messages (max ${maxMessages})` };
  }
  let totalChars = 0;
  for (const raw of b.messages) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { ok: false, status: 400, error: "Invalid message entry" };
    }
    const m = raw;
    if (typeof m.role !== "string" || !ALLOWED_ROLES.has(m.role)) {
      return { ok: false, status: 400, error: "Invalid message role" };
    }
    const size = textLength(m);
    if (size > maxMessageChars) {
      return { ok: false, status: 413, error: `Message too large (max ${maxMessageChars} chars)` };
    }
    totalChars += size;
    if (totalChars > maxTotalChars) {
      return { ok: false, status: 413, error: `Conversation too large (max ${maxTotalChars} chars)` };
    }
  }
  const images = imageStats(b.messages);
  if (images.inlineCount > 4) {
    return { ok: false, status: 413, error: "Too many images (max 4)" };
  }
  if (images.inlineChars > 4e5) {
    return { ok: false, status: 413, error: "Images too large (max 400000 chars)" };
  }
  if (images.inlineCount + images.remoteCount > 24) {
    return { ok: false, status: 413, error: "Too many images (max 24)" };
  }
  const media = mediaStats(b.messages);
  if (media.video > 1) {
    return { ok: false, status: 413, error: "Too many videos (max 1)" };
  }
  if (media.audio > 1) {
    return { ok: false, status: 413, error: "Too many audio clips (max 1)" };
  }
  for (const u of media.audioUrls) {
    if (!/^https:\/\//i.test(u)) {
      return { ok: false, status: 400, error: "audio url must be https" };
    }
    if (u.length > 2048) {
      return { ok: false, status: 400, error: "audio url too long" };
    }
  }
  if (media.chars > 145e5) {
    return { ok: false, status: 413, error: "Audio too large (max 14500000 chars)" };
  }
  const payload = {
    model,
    messages: b.messages,
    // 尊重调用方 stream 选择：主聊天显式传 true；queryExpand 等非流式调用传 false，
    // 旧实现强制 true 会让它们按 JSON 解析 SSE 文本 → 永远拿到空结果。
    stream: b.stream === true
  };
  if (typeof b.temperature === "number" && Number.isFinite(b.temperature)) {
    payload.temperature = Math.min(2, Math.max(0, b.temperature));
  }
  if (b.tools !== void 0) {
    if (!Array.isArray(b.tools)) {
      return { ok: false, status: 400, error: "tools must be an array" };
    }
    const toolsChars = textLength(b.tools);
    if (toolsChars > maxToolsChars) {
      return { ok: false, status: 413, error: `Tools too large (max ${maxToolsChars} chars)` };
    }
    payload.tools = b.tools;
  }
  if (b.tool_choice !== void 0) {
    if (typeof b.tool_choice !== "string" || !ALLOWED_TOOL_CHOICES.has(b.tool_choice)) {
      return { ok: false, status: 400, error: "Invalid tool_choice" };
    }
    payload.tool_choice = b.tool_choice;
  }
  if (b.thinking !== void 0) {
    const th = b.thinking;
    if (!th || typeof th !== "object" || Array.isArray(th) || Object.keys(th).length !== 1 || th.type !== "enabled" && th.type !== "disabled") {
      return { ok: false, status: 400, error: "Invalid thinking" };
    }
    payload.thinking = { type: th.type };
  }
  return { ok: true, value: payload };
}
function isOriginAllowed(origin, allowed) {
  if (!origin) return true;
  return allowed.length > 0 && allowed.some((o) => o.trim() === origin);
}
function buildCorsHeaders(origin, allowed) {
  const headers = {
    "Access-Control-Allow-Headers": "authorization, content-type, x-client-info, apikey",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin"
  };
  if (isOriginAllowed(origin, allowed) && origin) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  MAX_MESSAGES_DEFAULT,
  MAX_MESSAGE_CHARS_DEFAULT,
  MAX_TOOLS_CHARS_DEFAULT,
  MAX_TOTAL_CHARS_DEFAULT,
  buildCorsHeaders,
  imageStats,
  isOriginAllowed,
  mediaStats,
  textLength,
  validateChatBody
});
