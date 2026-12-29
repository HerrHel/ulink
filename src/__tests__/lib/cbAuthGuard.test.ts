import { describe, expect, it, vi } from 'vitest'
import {
  installCbAuthGuard,
  type CbAppLike,
  type CbCredentialsLike,
} from '../../lib/cbAuthGuard.js'
import { isCredentialsFresh, parseExpiresAtMs } from '../../lib/cbCredentials.js'

vi.mock('../../lib/withLock.js', () => ({
  withLock: vi.fn(async (_name: string, fn: () => Promise<unknown>) => await fn()),
}))

function createMockCbApp(initialStored: CbCredentialsLike | null = null) {
  let storageCreds: CbCredentialsLike | null = initialStored ? { ...initialStored } : null
  const memorySyncs: Array<CbCredentialsLike | null> = []

  const localCredentials = {
    getStorageCredentials: vi.fn(async () => ({
      credentials: storageCreds ? { ...storageCreds } : null,
      isAccessKeyCredentials: false,
    })),
    setCredentials: vi.fn(async (creds: CbCredentialsLike | null | undefined) => {
      if (!creds || !creds.expires_in) {
        storageCreds = null
        return
      }
      storageCreds = { ...creds }
    }),
    syncMemoryCredentials: vi.fn((creds: CbCredentialsLike | null) => {
      memorySyncs.push(creds ? { ...creds } : null)
    }),
  }

  const origInternalRefresh = vi.fn(async (creds: CbCredentialsLike | null, _opts?: { throwError?: boolean }): Promise<CbCredentialsLike> => {
    const next: CbCredentialsLike = {
      access_token: `at-next-from-${creds?.refresh_token ?? 'none'}`,
      refresh_token: `rt-next-from-${creds?.refresh_token ?? 'none'}`,
      expires_in: 7200,
      expires_at: new Date(Date.now() + 7200_000).toISOString(),
    }
    await oauth2client.localCredentials.setCredentials(next)
    return next
  })

  const oauth2client = {
    localCredentials,
    _refreshToken: origInternalRefresh,
    refreshToken: vi.fn(async (creds: CbCredentialsLike | null, opts?: { throwError?: boolean }) =>
      oauth2client._refreshToken(creds, opts)),
    request: vi.fn(async (_url: string, _opts?: Record<string, unknown>): Promise<unknown> => ({ ok: true })),
  }

  const appFetch = vi.fn(async (_opts: Record<string, unknown>): Promise<{ statusCode: number; data: Record<string, unknown> }> => ({ statusCode: 200, data: { ok: true } }))

  const signOut = vi.fn(async () => {
    await oauth2client.localCredentials.setCredentials(null)
  })

  const app: CbAppLike = {
    auth: { signOut },
    oauthInstance: { oauth2client },
    request: { fetch: appFetch },
  }

  return {
    app,
    oauth2client,
    localCredentials,
    origInternalRefresh,
    appFetch,
    signOut,
    memorySyncs,
    getStorage: () => storageCreds,
    setStorageDirect: (next: CbCredentialsLike | null) => {
      storageCreds = next ? { ...next } : null
    },
  }
}

describe('cbAuthGuard', () => {
  describe('parseExpiresAtMs & isCredentialsFresh', () => {
    it('支持 Date、ISO 字符串、Unix 秒与毫秒时间戳', () => {
      const targetMs = Date.UTC(2026, 11, 15, 12, 0, 0)
      const targetSec = Math.floor(targetMs / 1000)

      expect(parseExpiresAtMs(new Date(targetMs))).toBe(targetMs)
      expect(parseExpiresAtMs(new Date(targetMs).toISOString())).toBe(targetMs)
      expect(parseExpiresAtMs(targetSec)).toBe(targetSec * 1000)
      expect(parseExpiresAtMs(targetMs)).toBe(targetMs)
      expect(parseExpiresAtMs(String(targetSec))).toBe(targetSec * 1000)
      expect(parseExpiresAtMs(String(targetMs))).toBe(targetMs)
      expect(parseExpiresAtMs(null)).toBeNull()
      expect(parseExpiresAtMs('')).toBeNull()
      expect(parseExpiresAtMs('not-a-date')).toBeNull()
      expect(parseExpiresAtMs(0)).toBeNull()
      expect(parseExpiresAtMs(-10)).toBeNull()
    })

    it('isCredentialsFresh 按缓冲窗口校验 access_token 与 expires_at', () => {
      const now = Date.now()
      expect(isCredentialsFresh(null)).toBe(false)
      expect(isCredentialsFresh({ expires_at: now + 60_000 })).toBe(false)
      expect(isCredentialsFresh({ access_token: 'tok' })).toBe(false)
      expect(isCredentialsFresh({ access_token: 'tok', expires_at: now + 10_000 }, 15_000)).toBe(false)
      expect(isCredentialsFresh({ access_token: 'tok', expires_at: now + 60_000 }, 15_000)).toBe(true)
      expect(isCredentialsFresh({ accessToken: 'tok-camel', expires_at: Math.floor((now + 60_000) / 1000) }, 15_000)).toBe(true)
    })
  })

  describe('installCbAuthGuard', () => {
    it('幂等安装，且忽略非真实 CloudBase SDK 对象', () => {
      expect(() => installCbAuthGuard(null)).not.toThrow()
      expect(() => installCbAuthGuard({})).not.toThrow()

      const mock = createMockCbApp({
        access_token: 'at-1',
        refresh_token: 'rt-1',
        expires_in: 7200,
        expires_at: Date.now() + 7200_000,
      })

      installCbAuthGuard(mock.app)
      const wrappedRefresh = mock.oauth2client._refreshToken
      const wrappedSetCreds = mock.localCredentials.setCredentials
      installCbAuthGuard(mock.app)

      expect(mock.oauth2client._refreshToken).toBe(wrappedRefresh)
      expect(mock.localCredentials.setCredentials).toBe(wrappedSetCreds)
    })

    it('并发刷新串行化并在进锁后复用已轮换凭证，仅打一次后端刷新', async () => {
      const staleCreds: CbCredentialsLike = {
        access_token: 'at-old',
        refresh_token: 'rt-1',
        expires_in: 7200,
        expires_at: Date.now() - 10_000,
      }
      const mock = createMockCbApp(staleCreds)

      let releaseRefresh!: () => void
      const refreshGate = new Promise<void>((resolve) => {
        releaseRefresh = resolve
      })
      mock.origInternalRefresh.mockImplementationOnce(async () => {
        await refreshGate
        const rotated: CbCredentialsLike = {
          access_token: 'at-2',
          refresh_token: 'rt-2',
          expires_in: 7200,
          expires_at: Date.now() + 7200_000,
        }
        await mock.oauth2client.localCredentials.setCredentials(rotated)
        return rotated
      })

      installCbAuthGuard(mock.app)

      const p1 = mock.oauth2client._refreshToken(staleCreds)
      const p2 = mock.oauth2client._refreshToken(staleCreds)
      releaseRefresh()

      const [r1, r2] = await Promise.all([p1, p2])
      expect(mock.origInternalRefresh).toHaveBeenCalledTimes(1)
      expect(r1.access_token).toBe('at-2')
      expect(r2.access_token).toBe('at-2')
      expect(r2.refresh_token).toBe('rt-2')
      expect(mock.memorySyncs[mock.memorySyncs.length - 1]?.refresh_token).toBe('rt-2')
    })

    it('当外部标签在刷新在途期间轮换了 token 时，阻止 invalid_grant 误清存储并复用新凭证', async () => {
      const oldCreds: CbCredentialsLike = {
        access_token: 'at-1',
        refresh_token: 'rt-1',
        expires_in: 7200,
        expires_at: Date.now() - 5_000,
      }
      const mock = createMockCbApp(oldCreds)

      mock.origInternalRefresh.mockImplementationOnce(async () => {
        // 模拟另一标签页抢先写入 rt-2，导致本标签拿到 invalid_grant 并试图 setCredentials(null)
        mock.setStorageDirect({
          access_token: 'at-2-from-other-tab',
          refresh_token: 'rt-2-from-other-tab',
          expires_in: 7200,
          expires_at: Date.now() + 7200_000,
        })
        await mock.oauth2client.localCredentials.setCredentials(null)
        throw { error: 'invalid_grant', error_description: 'refresh token already used' }
      })

      installCbAuthGuard(mock.app)

      const res = await mock.oauth2client._refreshToken(oldCreds)
      expect(res.access_token).toBe('at-2-from-other-tab')
      expect(res.refresh_token).toBe('rt-2-from-other-tab')
      expect(mock.getStorage()?.refresh_token).toBe('rt-2-from-other-tab')
    })

    it('显式 auth.signOut 允许清空本地存储凭证', async () => {
      const mock = createMockCbApp({
        access_token: 'at-1',
        refresh_token: 'rt-1',
        expires_in: 7200,
        expires_at: Date.now() + 7200_000,
      })
      installCbAuthGuard(mock.app)

      await mock.app.auth!.signOut!()
      expect(mock.getStorage()).toBeNull()
    })

    it('oauth2client.request 遇到 unauthenticated 时先静默刷新并重试一次', async () => {
      const mock = createMockCbApp({
        access_token: 'at-expired',
        refresh_token: 'rt-1',
        expires_in: 7200,
        expires_at: Date.now() - 1000,
      })

      const rawRequest = mock.oauth2client.request
      rawRequest.mockImplementationOnce(async () => {
        // 模拟 SDK 原逻辑在 unauthenticated 时尝试 setCredentials(null)
        await mock.oauth2client.localCredentials.setCredentials(null)
        throw { error: 'unauthenticated', error_description: 'token expired' }
      })
      rawRequest.mockImplementationOnce(async (_url, opts) => ({
        ok: true,
        retried: opts?._ulinkRetriedAuth === true,
      }))

      installCbAuthGuard(mock.app)

      const result = await mock.oauth2client.request('/user/me', {
        method: 'GET',
        withCredentials: true,
        headers: { Authorization: 'Bearer at-expired' },
      })

      expect(result).toEqual({ ok: true, retried: true })
      expect(mock.origInternalRefresh).toHaveBeenCalledTimes(1)
      expect(mock.getStorage()?.access_token).toBe('at-next-from-rt-1')
      // 重试时已去掉旧 Authorization，由 SDK 重注新 token
      const secondCallOpts = rawRequest.mock.calls[1]?.[1]
      expect(secondCallOpts?.headers).not.toHaveProperty('Authorization')
    })

    it('oauth2client.request 若刷新失败仍抛出原始 unauthenticated 错误', async () => {
      const mock = createMockCbApp({
        access_token: 'at-expired',
        refresh_token: 'rt-1',
        expires_in: 7200,
        expires_at: Date.now() - 1000,
      })
      const rawRequest = mock.oauth2client.request
      rawRequest.mockRejectedValueOnce({
        error: 'unauthenticated',
        error_description: 'token expired',
      })
      mock.origInternalRefresh.mockRejectedValueOnce({ error: 'unreachable' })

      installCbAuthGuard(mock.app)

      await expect(
        mock.oauth2client.request('/user/me', { method: 'GET', withCredentials: true }),
      ).rejects.toEqual({ error: 'unauthenticated', error_description: 'token expired' })
      expect(rawRequest).toHaveBeenCalledTimes(1)
      // 网络失败未抹掉本地存储凭证
      expect(mock.getStorage()?.refresh_token).toBe('rt-1')
    })

    it('oauth2client.request 若其他标签在请求期间轮换了凭证，直接同步内存重试', async () => {
      const mock = createMockCbApp({
        access_token: 'at-1',
        refresh_token: 'rt-1',
        expires_in: 7200,
        expires_at: Date.now() + 7200_000,
      })
      const rawRequest = mock.oauth2client.request
      rawRequest
        .mockImplementationOnce(async () => {
          mock.setStorageDirect({
            access_token: 'at-2-other-tab',
            refresh_token: 'rt-2-other-tab',
            expires_in: 7200,
            expires_at: Date.now() + 7200_000,
          })
          throw { error: 'unauthenticated', error_description: 'stale token' }
        })
        .mockResolvedValueOnce({ ok: true, retried: true })

      installCbAuthGuard(mock.app)

      const res = await mock.oauth2client.request('/user/me', { method: 'GET', withCredentials: true })
      expect(res).toEqual({ ok: true, retried: true })
      expect(mock.origInternalRefresh).not.toHaveBeenCalled()
      expect(mock.memorySyncs[mock.memorySyncs.length - 1]?.access_token).toBe('at-2-other-tab')
    })

    it('app.request.fetch 在 401（app.rdb shouldThrowOnError=false）时刷新一次并重放', async () => {
      const mock = createMockCbApp({
        access_token: 'at-expired',
        refresh_token: 'rt-1',
        expires_in: 7200,
        expires_at: Date.now() - 1000,
      })

      const rawFetch = mock.appFetch
      rawFetch
        .mockResolvedValueOnce({ statusCode: 401, data: { message: 'JWT expired' } })
        .mockResolvedValueOnce({ statusCode: 200, data: { rows: [1] } })

      installCbAuthGuard(mock.app)

      const res = await mock.app.request!.fetch!({ url: 'https://example.com/rdb/rest', method: 'GET' })
      expect(res).toEqual({ statusCode: 200, data: { rows: [1] } })
      expect(mock.origInternalRefresh).toHaveBeenCalledTimes(1)
      expect(rawFetch).toHaveBeenCalledTimes(2)
      expect(rawFetch.mock.calls[1]?.[0]?._ulinkRetriedAuth).toBe(true)
    })

    it('app.request.fetch 若其他标签已在请求期间更新 access_token，直接同步内存重试而不再刷新', async () => {
      const mock = createMockCbApp({
        access_token: 'at-1',
        refresh_token: 'rt-1',
        expires_in: 7200,
        expires_at: Date.now() + 7200_000,
      })

      const rawFetch = mock.appFetch
      rawFetch
        .mockImplementationOnce(async () => {
          mock.setStorageDirect({
            access_token: 'at-2-rotated',
            refresh_token: 'rt-2-rotated',
            expires_in: 7200,
            expires_at: Date.now() + 7200_000,
          })
          return { statusCode: 401, data: { message: 'expired' } }
        })
        .mockResolvedValueOnce({ statusCode: 200, data: { ok: true } })

      installCbAuthGuard(mock.app)

      const res = await mock.app.request!.fetch!({ url: 'https://example.com/rdb/rest' })
      expect(res).toEqual({ statusCode: 200, data: { ok: true } })
      expect(mock.origInternalRefresh).not.toHaveBeenCalled()
      expect(mock.memorySyncs[mock.memorySyncs.length - 1]?.access_token).toBe('at-2-rotated')
    })

    it('app.request.fetch 对显式 token 或 withCredentials=false 不触发刷新重试', async () => {
      const mock = createMockCbApp({
        access_token: 'at-1',
        refresh_token: 'rt-1',
        expires_in: 7200,
        expires_at: Date.now() + 7200_000,
      })
      mock.appFetch.mockResolvedValue({ statusCode: 401, data: {} })
      installCbAuthGuard(mock.app)

      const res1 = await mock.app.request!.fetch!({ url: 'https://example.com', withCredentials: false })
      const res2 = await mock.app.request!.fetch!({ url: 'https://example.com', token: 'explicit-tok' })
      expect(res1).toEqual({ statusCode: 401, data: {} })
      expect(res2).toEqual({ statusCode: 401, data: {} })
      expect(mock.origInternalRefresh).not.toHaveBeenCalled()
    })
  })

  describe('刷新在途时，另一个标签页登出或换号', () => {
    const creds = (rt: string): CbCredentialsLike => ({
      access_token: `at-${rt}`, refresh_token: rt, expires_in: 7200, expires_at: new Date(Date.now() - 1000).toISOString(),
    })
    async function refreshWhile(during: (m: ReturnType<typeof createMockCbApp>) => void) {
      const m = createMockCbApp(creds('rt1'))
      m.origInternalRefresh.mockImplementation(async () => {
        during(m)
        const next = { ...creds('rt2'), expires_at: new Date(Date.now() + 7200_000).toISOString() }
        await m.oauth2client.localCredentials.setCredentials(next)
        return next
      })
      installCbAuthGuard(m.app)
      const result = await m.oauth2client._refreshToken(creds('rt1')).catch((e: unknown) => e)
      return { m, result }
    }

    it('已登出：新令牌不写回，请求按未登录失败', async () => {
      const { m, result } = await refreshWhile((x) => x.setStorageDirect(null))
      expect(m.getStorage()).toBeNull()
      expect(m.memorySyncs[m.memorySyncs.length - 1]).toBeNull()
      expect(result).toMatchObject({ error: 'unauthenticated' })
    })

    it('已换号：不覆盖新账号的令牌', async () => {
      const { m, result } = await refreshWhile((x) => x.setStorageDirect(creds('rt-B')))
      expect(m.getStorage()?.refresh_token).toBe('rt-B')
      expect(result).toMatchObject({ refresh_token: 'rt-B' })
    })

    it('期间没变、或存储一时读不出来：照常写入，不误登出', async () => {
      const ok = await refreshWhile(() => {})
      expect(ok.m.getStorage()?.refresh_token).toBe('rt2')
      const bad = await refreshWhile((x) => { x.localCredentials.getStorageCredentials.mockRejectedValue(new Error('idb')) })
      expect(bad.m.getStorage()?.refresh_token).toBe('rt2')
    })
  })

  describe('另一个标签页换成别的账号：原账号的请求不能带新账号的令牌重发', () => {
    const jwt = (sub: string, n = 1) => `h.${btoa(JSON.stringify({ sub, n }))}.s`
    const credsOf = (sub: string, n = 1, freshMs = 7200_000): CbCredentialsLike => ({
      access_token: jwt(sub, n), refresh_token: `rt-${sub}-${n}`, expires_in: 7200, expires_at: new Date(Date.now() + freshMs).toISOString(),
    })
    const unauthorized = { statusCode: 401, data: {} }

    it.each([['A', 2, 2], ['B', 1, 1]])('数据库请求 401 期间存储变成 %s：重发与否看账号', async (sub, n, sends) => {
      const m = createMockCbApp(credsOf('A'))
      m.appFetch.mockImplementation(async () => { m.setStorageDirect(credsOf(sub, n)); return unauthorized })
      installCbAuthGuard(m.app)
      expect(await m.app.request!.fetch!({ url: 'https://x.test' })).toEqual(unauthorized)
      expect(m.appFetch).toHaveBeenCalledTimes(sends)
      expect(m.memorySyncs[m.memorySyncs.length - 1]?.access_token).toBe(jwt(sub, n))
    })

    it('数据库请求 401 后刷新，刷新途中换号：不重发', async () => {
      const m = createMockCbApp(credsOf('A'))
      m.appFetch.mockResolvedValue({ statusCode: 401, data: {} })
      m.origInternalRefresh.mockImplementation(async () => {
        m.setStorageDirect(credsOf('B'))
        await m.oauth2client.localCredentials.setCredentials(credsOf('A', 2))
        return credsOf('A', 2)
      })
      installCbAuthGuard(m.app)
      expect(await m.app.request!.fetch!({ url: 'https://x.test' })).toEqual(unauthorized)
      expect(m.appFetch).toHaveBeenCalledTimes(1)
      expect(m.getStorage()?.refresh_token).toBe('rt-B-1')
    })

    it('用户接口未认证期间换号：抛原错误，不重发', async () => {
      const m = createMockCbApp(credsOf('A'))
      const send = m.oauth2client.request
      send.mockImplementation(async () => { m.setStorageDirect(credsOf('B')); throw { error: 'unauthenticated' } })
      installCbAuthGuard(m.app)
      await expect(m.oauth2client.request('/me', { withCredentials: true })).rejects.toEqual({ error: 'unauthenticated' })
      expect(send).toHaveBeenCalledTimes(1)
    })

    it('发请求前取令牌时发现已换号：中止请求；会话恢复则拿到新账号的凭证去切换', async () => {
      const m = createMockCbApp(credsOf('B'))
      installCbAuthGuard(m.app)
      const old = credsOf('A', 1, -1000)
      await expect(m.oauth2client._refreshToken(old)).rejects.toMatchObject({ error: 'aborted' })
      await expect(m.oauth2client.refreshToken(old)).resolves.toMatchObject({ refresh_token: 'rt-B-1' })
      expect(m.origInternalRefresh).not.toHaveBeenCalled()
    })
  })
})
