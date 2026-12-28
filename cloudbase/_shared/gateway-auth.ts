/**
 * gateway-auth — 云函数侧的 CloudBase 邮箱验证码（与 js-sdk 的 signInWithOtp / verifyOtp 走同一组接口）
 *
 * 用于「再验证一次是不是本人」：admin-console 登录、account 注销。
 * verifyCode 返回验证码实际对应的 uid，调用方必须与期望的 uid 比对。
 */
export interface GatewayDeps {
  envId: string
  /** cb-auth 验签：令牌 → uid */
  verifyToken(bearer: string): Promise<string | null>
  fetch?: typeof fetch
}

export interface GatewayAuth {
  /** 发验证码，返回校验用的编号；发送失败抛错 */
  sendCode(email: string): Promise<string>
  /** 验证码不对返回 null；上游故障抛错 */
  verifyCode(email: string, verificationId: string, code: string): Promise<string | null>
}

export function createGatewayAuth(d: GatewayDeps): GatewayAuth {
  const base = `https://${d.envId}.api.tcloudbasegateway.com/auth/v1`
  const post = async (path: string, body: Record<string, unknown>) => {
    const res = await (d.fetch ?? fetch)(`${base}/${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ client_id: d.envId, ...body }),
      signal: AbortSignal.timeout(8000),
    })
    const json = await res.json().catch(() => ({})) as Record<string, unknown>
    return { ok: res.ok, status: res.status, json }
  }
  return {
    async sendCode(email) {
      const r = await post('verification', { email, usage: 'email', target: 'USER' })
      const id = r.json.verification_id
      if (!r.ok || typeof id !== 'string' || !id) throw new Error(`send code: ${r.status} ${String(r.json.error || '')}`)
      return id
    },
    async verifyCode(email, verificationId, code) {
      const v = await post('verification/verify', { verification_id: verificationId, verification_code: code })
      if (v.status >= 500) throw new Error(`verify code: ${v.status}`)
      const token = v.json.verification_token
      if (!v.ok || typeof token !== 'string') return null
      const s = await post('signin', { username: email, verification_token: token })
      const access = s.json.access_token
      if (!s.ok || typeof access !== 'string') throw new Error(`signin: ${s.status} ${String(s.json.error || '')}`)
      return d.verifyToken(`Bearer ${access}`)
    },
  }
}
