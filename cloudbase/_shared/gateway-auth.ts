/**
 * gateway-auth — 云函数侧的 CloudBase 邮箱验证码（与 js-sdk 的 signInWithOtp / verifyOtp 走同一组接口）
 *
 * 用于「再验证一次是不是本人」：admin-console 登录、account 注销。
 * verifyCode / verifyOwner 返回验证码实际对应的 uid，调用方必须与期望的 uid 比对。
 */
export interface GatewayDeps {
  envId: string
  /** cb-auth 验签：令牌 → uid */
  verifyToken(bearer: string): Promise<string | null>
  fetch?: typeof fetch
}

export interface VerifiedOwner {
  uid: string
  /**
   * 以本人身份删除自己的登录账号，不可恢复；失败抛错。
   * 验证码换来的凭证再换一个临时授权（sudo），全程不需要平台管理密钥。
   */
  deleteAccount(): Promise<void>
}

export interface GatewayAuth {
  /** 发验证码，返回校验用的编号；发送失败抛错 */
  sendCode(email: string): Promise<string>
  /** 验证码不对返回 null；上游故障抛错 */
  verifyCode(email: string, verificationId: string, code: string): Promise<string | null>
  /** 同 verifyCode，另带以本人身份删除账号的能力 */
  verifyOwner(email: string, verificationId: string, code: string): Promise<VerifiedOwner | null>
}

export function createGatewayAuth(d: GatewayDeps): GatewayAuth {
  const base = `https://${d.envId}.api.tcloudbasegateway.com/auth/v1`
  const send = async (method: string, path: string, body?: Record<string, unknown>, access?: string, timeoutMs = 8000) => {
    const res = await (d.fetch ?? fetch)(`${base}/${path}`, {
      method,
      headers: { 'Content-Type': 'application/json', ...(access ? { Authorization: `Bearer ${access}` } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    })
    const json = await res.json().catch(() => ({})) as Record<string, unknown>
    return { ok: res.ok, status: res.status, json }
  }
  const post = (path: string, body: Record<string, unknown>) => send('POST', path, { client_id: d.envId, ...body })

  const verifyOwner: GatewayAuth['verifyOwner'] = async (email, verificationId, code) => {
    const v = await post('verification/verify', { verification_id: verificationId, verification_code: code })
    if (v.status >= 500) throw new Error(`verify code: ${v.status}`)
    const token = v.json.verification_token
    if (!v.ok || typeof token !== 'string') return null
    const s = await post('signin', { username: email, verification_token: token })
    const access = s.json.access_token
    if (!s.ok || typeof access !== 'string') throw new Error(`signin: ${s.status} ${String(s.json.error || '')}`)
    const uid = await d.verifyToken(`Bearer ${access}`)
    if (!uid) return null
    return {
      uid,
      async deleteAccount() {
        const g = await send('POST', 'user/sudo', { verification_token: token }, access, 4000)
        const sudo = g.json.sudo_token
        if (!g.ok || typeof sudo !== 'string' || !sudo) throw new Error(`sudo: ${g.status} ${String(g.json.error || '')}`)
        const r = await send('DELETE', `user/me?sudo_token=${encodeURIComponent(sudo)}`, undefined, access, 6000)
        if (!r.ok) throw new Error(`delete account: ${r.status} ${String(r.json.error || '')}`)
      },
    }
  }
  return {
    async sendCode(email) {
      const r = await post('verification', { email, usage: 'email', target: 'USER' })
      const id = r.json.verification_id
      if (!r.ok || typeof id !== 'string' || !id) throw new Error(`send code: ${r.status} ${String(r.json.error || '')}`)
      return id
    },
    verifyOwner,
    verifyCode: async (email, verificationId, code) => (await verifyOwner(email, verificationId, code))?.uid ?? null,
  }
}
