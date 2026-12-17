/**
 * share-ssr 子进程测试夹具：替代全局 fetch()（undici 连接池在 Windows + Node 24 下
 * 随 Vitest forks worker 退出时偶发 0xC0000409 / Worker exited unexpectedly），
 * 改用短连接 node:http（agent: false）并确保 stderr 被消费、子进程退出后再结束测试。
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { request as httpRequest } from 'node:http'
import { createServer } from 'node:net'
import { resolve } from 'node:path'

const ROOT = resolve(__dirname, '../../..')
const FN_DIR = resolve(ROOT, 'cloudbase/functions/share-ssr')
const ENTRY = resolve(FN_DIR, 'index.js')
const FAKE_SDK = resolve(__dirname, 'share-ssr-fake-sdk.cjs')

export interface ShareSsrResponse {
  status: number
  headers: { get: (name: string) => string | null }
  text: () => Promise<string>
  json: <T = unknown>() => Promise<T>
}

export interface ShareSsrHandle {
  port: number
  base: string
  getStdout: () => string
  request: (path: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<ShareSsrResponse>
  stop: () => Promise<void>
}

function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const srv = createServer()
    srv.once('error', fail)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => done(port))
    })
  })
}

export async function startShareSsrChild(extraEnv: Record<string, string> = {}): Promise<ShareSsrHandle> {
  const port = await freePort()
  let stdout = ''
  const child: ChildProcess = spawn(process.execPath, ['-r', FAKE_SDK, ENTRY], {
    cwd: FN_DIR,
    env: {
      ...process.env,
      PORT: String(port),
      CLOUDBASE_ENV_ID: 'test-env',
      CLOUDBASE_APIKEY: 'test-key',
      APP_ORIGIN: 'https://ulink.ren',
      ...extraEnv,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  // 持续消费 stderr，避免子进程输出告警把管道撑满或退出时留未排空句柄
  child.stderr?.resume()

  await new Promise<void>((done, fail) => {
    let settled = false
    const cleanup = () => {
      child.stdout?.off('data', onReadyData)
      child.off('exit', onEarlyExit)
      clearTimeout(timer)
    }
    const onReadyData = () => {
      if (!settled && stdout.includes('listening')) {
        settled = true
        cleanup()
        done()
      }
    }
    const onEarlyExit = (code: number | null) => {
      if (!settled) {
        settled = true
        cleanup()
        fail(new Error(`share-ssr 子进程提前退出，code=${code}`))
      }
    }
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        cleanup()
        fail(new Error('share-ssr 子进程 10s 内未就绪'))
      }
    }, 10_000)

    child.stdout?.on('data', (d) => {
      stdout += String(d)
    })
    child.stdout?.on('data', onReadyData)
    child.once('exit', onEarlyExit)
  })

  const base = `http://127.0.0.1:${port}`

  function request(
    path: string,
    init?: { method?: string; headers?: Record<string, string>; body?: string },
  ): Promise<ShareSsrResponse> {
    return new Promise((resolveRes, rejectRes) => {
      const headers: Record<string, string> = {
        ...(init?.headers || {}),
        connection: 'close',
      }
      if (init?.body !== undefined && !Object.keys(headers).some((k) => k.toLowerCase() === 'content-length')) {
        headers['content-length'] = String(Buffer.byteLength(init.body, 'utf8'))
      }
      const req = httpRequest(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method: init?.method || 'GET',
          headers,
          agent: false,
        },
        (res) => {
          const chunks: Buffer[] = []
          res.on('data', (c: Buffer) => chunks.push(c))
          res.on('end', () => {
            const rawText = Buffer.concat(chunks).toString('utf8')
            resolveRes({
              status: res.statusCode ?? 0,
              headers: {
                get(name: string): string | null {
                  const val = res.headers[name.toLowerCase()]
                  if (Array.isArray(val)) return val.join(', ')
                  return typeof val === 'string' ? val : null
                },
              },
              text: async () => rawText,
              json: async <T = unknown>() => JSON.parse(rawText) as T,
            })
          })
          res.on('error', rejectRes)
        },
      )
      req.on('error', rejectRes)
      if (init?.body !== undefined) req.write(init.body)
      req.end()
    })
  }

  async function stop(): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) {
      child.stdout?.destroy()
      child.stderr?.destroy()
      return
    }
    await new Promise<void>((done) => {
      let timer: ReturnType<typeof setTimeout> | null = null
      const finish = () => {
        if (timer) clearTimeout(timer)
        child.stdout?.destroy()
        child.stderr?.destroy()
        done()
      }
      child.once('exit', finish)
      child.kill()
      timer = setTimeout(finish, 3000)
      timer.unref?.()
    })
  }

  return {
    port,
    base,
    getStdout: () => stdout,
    request,
    stop,
  }
}
