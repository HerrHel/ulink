# 法律文档更新记录（2026-12-09）

## 变更原因

Edge 商店审核扩展 2.0 时以「1.5.2 Personal Information：提供的网址不含隐私政策」驳回：

1. 商店填写的隐私政策网址 `https://ulink.ren/privacy.html` 自 2026-10-27 起只是跳转桩页，审核员看到的是「隐私政策已迁移」；
2. 现行隐私政策 `/legal/privacy-policy.html` 全文没有提到浏览器扩展。

扩展的数据流此前已存在（2.0 起扩展不设服务器、不直连数据库，读取的网页信息只用于预填保存弹窗），本次为**补充披露**，未新增处理目的或个人信息种类，故生效日期沿用 2026-10-25，仅更新「更新日期」。

## 具体修订

| # | 文档 / 章节 | 旧 | 新 |
|---|---|---|---|
| 1 | 隐私政策 新增 §1.5「浏览器扩展」 | 无 | 说明读取的信息与时机（侧边栏打开时的当前页；主动保存时的标题、描述、划选文字、视频时间与字幕）、去向（本机传递，保存后同网页版规则）、不做的事、各权限用途、卸载即停止 |
| 2 | 隐私政策页眉 | 更新日期 2026-11-24 | 更新日期 2026-12-09 |

## 对应代码

- `extension/background.js`（`extractTabMeta`、`GET_CURRENT_TAB`）、`extension/sidepanel.js`（切换标签时推送当前页）、`extension/panel-bridge.js`（`buildTabPayload`）
- `extension/manifest.json`（permissions：sidePanel、activeTab、contextMenus、scripting；host：ulink.ren）

## 商店侧需同步

- Edge 合作伙伴中心「隐私政策 URL」改为 `https://ulink.ren/legal/privacy-policy.html`；
- 商店描述末尾的隐私政策链接同步改为上述地址（`outputs/edge-store/listing-*.txt`）。
