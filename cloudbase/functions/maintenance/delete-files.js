// 本文件由 scripts/build-fn-assets.mjs 从 cloudbase/_shared/delete-files.ts 生成，请勿手改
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

// cloudbase/_shared/delete-files.ts
var delete_files_exports = {};
__export(delete_files_exports, {
  deleteFiles: () => deleteFiles
});
module.exports = __toCommonJS(delete_files_exports);
var BATCH = 50;
var succeeded = (f) => !!f && (f.code === 0 || f.code === "0" || f.code === "SUCCESS" || f.status === "ok");
async function deleteFiles(app, fileList, deadline = Infinity) {
  let deleted = 0;
  let error = null;
  for (let i = 0; i < fileList.length && Date.now() < deadline; i += BATCH) {
    try {
      const r = await app.deleteFile({ fileList: fileList.slice(i, i + BATCH) });
      if (r?.code) error = `${r.code}: ${r.message || ""}`;
      deleted += (r?.fileList || r?.data?.fileList || []).filter(succeeded).length;
    } catch (e) {
      error = e instanceof Error ? e.message : String(e);
    }
  }
  return { deleted, error };
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  deleteFiles
});
