/**
 * 第三方登录方式开关
 *
 * 2026-12-10 实测：CloudBase 生产环境未配置 GitHub / Google 身份源，点击后驱动返回
 * 「provider github not found」「provider google not found」，按钮对所有用户都必然失败，故先全部隐藏。
 *
 * 在 CloudBase 控制台「身份认证 → 登录方式」配好对应身份源（需先在 GitHub / Google 申请 OAuth 应用）
 * 并实测能走通后，把它加回下面的列表即可重新显示。登录弹窗只渲染列表里的按钮；列表为空时
 * 「或」分隔线也一并隐藏。扩展侧边栏里的第三方登录会改在新标签页进行（见 stores/auth.ts）。
 */
export type OAuthProvider = 'github' | 'google'

export const ENABLED_OAUTH_PROVIDERS: readonly OAuthProvider[] = []
