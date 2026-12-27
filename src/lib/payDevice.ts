/**
 * payDevice.ts — 付款时的设备判断
 *
 * 只看浏览器标识，不看窗口宽窄：服务端按同一判断决定支付宝给手机收银台还是电脑付款码，
 * 拉窄的电脑窗口、扩展侧边栏仍按电脑处理。
 */
const ua = (): string => (typeof navigator === 'undefined' ? '' : navigator.userAgent)

export const isPhoneBrowser = (): boolean => /Mobile|Android|iPhone|iPad/i.test(ua())

/** 微信内置浏览器：通常打不开支付宝，要引导到系统浏览器 */
export const isWeChatBrowser = (): boolean => /MicroMessenger/i.test(ua())
