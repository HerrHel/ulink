// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/chat-meter.ts 生成，请勿手改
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

// cloudbase/_shared/chat-meter.ts
var chat_meter_exports = {};
__export(chat_meter_exports, {
  createChatMeter: () => createChatMeter,
  settledTokens: () => settledTokens,
  shouldReleaseCharge: () => shouldReleaseCharge
});
module.exports = __toCommonJS(chat_meter_exports);
var MAX_BUFFER_CHARS = 2e6;
function createChatMeter(sse) {
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  let textChars = 0;
  let usage = null;
  function consume(json) {
    if (!json || typeof json !== "object") return;
    const data = json;
    for (const choice of Array.isArray(data.choices) ? data.choices : []) {
      const part = choice?.delta || choice?.message;
      if (!part) continue;
      for (const v of [part.reasoning_content, part.content]) if (typeof v === "string") textChars += v.length;
      for (const call of Array.isArray(part.tool_calls) ? part.tool_calls : []) {
        const fn = call?.function;
        if (typeof fn?.name === "string") textChars += fn.name.length;
        if (typeof fn?.arguments === "string") textChars += fn.arguments.length;
      }
    }
    const prompt = Number(data.usage?.prompt_tokens);
    const completion = Number(data.usage?.completion_tokens);
    if (prompt > 0 && completion >= 0) usage = { prompt, completion };
  }
  function consumeText(text) {
    try {
      consume(JSON.parse(text));
    } catch {
    }
  }
  function consumeLine(line) {
    const s = line.trim();
    if (s.startsWith("data:")) consumeText(s.slice(5));
  }
  function append(text) {
    buffer += text;
    if (sse) {
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) consumeLine(line);
    }
    if (buffer.length > MAX_BUFFER_CHARS) buffer = "";
  }
  return {
    push(chunk) {
      append(decoder.decode(chunk, { stream: true }));
    },
    end() {
      append(decoder.decode());
      if (sse) consumeLine(buffer);
      else consumeText(buffer);
      buffer = "";
    },
    get textChars() {
      return textChars;
    },
    get usage() {
      return usage;
    }
  };
}
function settledTokens(meter, inChars, hasMedia) {
  const estimatedInput = Math.ceil(inChars / 2);
  if (!meter) return estimatedInput;
  if (!meter.usage) return Math.ceil((inChars + meter.textChars) / 2);
  return (hasMedia ? estimatedInput : meter.usage.prompt) + meter.usage.completion;
}
function shouldReleaseCharge(clientAborted, textChars, status) {
  return clientAborted ? textChars === 0 : status >= 400;
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  createChatMeter,
  settledTokens,
  shouldReleaseCharge
});
