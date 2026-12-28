// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/gateway-auth.ts 生成，请勿手改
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

// cloudbase/_shared/gateway-auth.ts
var gateway_auth_exports = {};
__export(gateway_auth_exports, {
  createGatewayAuth: () => createGatewayAuth
});
module.exports = __toCommonJS(gateway_auth_exports);
function createGatewayAuth(d) {
  const base = `https://${d.envId}.api.tcloudbasegateway.com/auth/v1`;
  const post = async (path, body) => {
    const res = await (d.fetch ?? fetch)(`${base}/${path}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ client_id: d.envId, ...body }),
      signal: AbortSignal.timeout(8e3)
    });
    const json = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, json };
  };
  return {
    async sendCode(email) {
      const r = await post("verification", { email, usage: "email", target: "USER" });
      const id = r.json.verification_id;
      if (!r.ok || typeof id !== "string" || !id) throw new Error(`send code: ${r.status} ${String(r.json.error || "")}`);
      return id;
    },
    async verifyCode(email, verificationId, code) {
      const v = await post("verification/verify", { verification_id: verificationId, verification_code: code });
      if (v.status >= 500) throw new Error(`verify code: ${v.status}`);
      const token = v.json.verification_token;
      if (!v.ok || typeof token !== "string") return null;
      const s = await post("signin", { username: email, verification_token: token });
      const access = s.json.access_token;
      if (!s.ok || typeof access !== "string") throw new Error(`signin: ${s.status} ${String(s.json.error || "")}`);
      return d.verifyToken(`Bearer ${access}`);
    }
  };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  createGatewayAuth
});
