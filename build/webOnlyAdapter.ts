// CloudBase 3.10 的 app 以 WxRequest 是否存在探测小程序，auth 另查 default.isMatch()。
// Web 入口始终由 SDK 自带的浏览器适配器处理，含微信内置浏览器。
export default { runtime: 'wx_mp', isMatch: () => false }
export const WxRequest = undefined
export const WxMpWebSocket = undefined
export const wxMpStorage = undefined
export const parseQueryString = undefined
