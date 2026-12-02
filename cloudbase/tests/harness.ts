/**
 * 本地 PG 契约测试底座：PGlite（WASM 版真 PostgreSQL）回放 cloudbase/migrations 全部迁移。
 *
 * - 先执行 cloudbase-stub.sql：复刻 CloudBase 平台对象（anon/authenticated/service_role 三角色、
 *   auth.uid() 读会话 GUC、auth.users(id bigint, sub text)、storage 桩、平台默认授权）。
 * - 迁移按文件名顺序逐个执行，任何一个失败即整套红（= 迁移链本身不可重放）。
 * - globalSetup 回放一次后把数据目录打成快照，各测试文件从快照秒级恢复，互不污染。
 *
 * 已知与线上的差异（解读结果时注意）：
 * - 迁移以超级用户 postgres 执行，SECURITY DEFINER 函数的属主绕过 RLS（线上属主需同样具备
 *   BYPASSRLS，否则公开分享 RPC 根本不可用，所以该假设与线上行为一致）；
 * - PGlite 单连接，不能做真并发：死锁 / 加锁序类问题只能静态断言（见 static.test.ts）；
 * - now() 不可伪造：跨时区 / 跨日历用例只断言与当前时刻无关的不变量。
 */
import { PGlite } from '@electric-sql/pglite'
import { inject } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

export const ROOT = resolve(__dirname, '..')
export const MIGRATIONS_DIR = resolve(ROOT, 'migrations')
export const STUB_SQL = resolve(__dirname, 'cloudbase-stub.sql')

export function migrationFiles(): string[] {
  return readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort()
}

/** 从零回放：桩 + 全部迁移。失败时抛出带文件名的错误 */
export async function replayAll(): Promise<PGlite> {
  const db = new PGlite()
  await db.exec(readFileSync(STUB_SQL, 'utf8'))
  for (const f of migrationFiles()) {
    try {
      await db.exec(readFileSync(resolve(MIGRATIONS_DIR, f), 'utf8'))
    } catch (e) {
      throw new Error(`迁移回放失败 ${f}: ${(e as Error).message}`)
    }
  }
  return db
}

/** 从 globalSetup 生成的快照恢复（无快照时退回现场回放，便于单文件直接跑） */
export async function openDb(): Promise<PGlite> {
  const snap = inject('pgSnapshot')
  if (snap) {
    const buf = readFileSync(snap)
    return new PGlite({ loadDataDir: new Blob([buf]) })
  }
  return replayAll()
}

export type Role = 'anon' | 'authenticated' | 'service_role' | 'postgres'

export interface Result<T = Record<string, unknown>> {
  rows: T[]
  error: { code?: string; message: string } | null
}

/**
 * 以指定角色 + 身份执行一条语句，独立事务。
 * - commit=true：成功则提交（用来造数据）；默认也提交，失败自动回滚。
 * - uid：写入 request.jwt.claim.sub，对应线上 auth.uid()。
 */
export async function run<T = Record<string, unknown>>(
  db: PGlite,
  role: Role,
  uid: string | null,
  sql: string,
  params: unknown[] = [],
  opts: { email?: string } = {},
): Promise<Result<T>> {
  await db.exec('BEGIN')
  try {
    await db.query(`SELECT set_config('request.jwt.claim.sub', $1, true)`, [uid ?? ''])
    await db.query(`SELECT set_config('request.jwt.claim.email', $1, true)`, [opts.email ?? ''])
    if (role !== 'postgres') await db.exec(`SET LOCAL ROLE ${role}`)
    const r = await db.query<T>(sql, params)
    await db.exec('COMMIT')
    return { rows: r.rows, error: null }
  } catch (e) {
    await db.exec('ROLLBACK')
    const err = e as { code?: string; message: string }
    return { rows: [], error: { code: err.code, message: err.message } }
  }
}

/** 断言成功并返回行 */
export async function ok<T = Record<string, unknown>>(
  db: PGlite, role: Role, uid: string | null, sql: string, params: unknown[] = [], opts: { email?: string } = {},
): Promise<T[]> {
  const r = await run<T>(db, role, uid, sql, params, opts)
  if (r.error) throw new Error(`期望成功但失败 [${role}/${uid}] ${sql}\n  → ${r.error.code} ${r.error.message}`)
  return r.rows
}

/** 单值 RPC 便捷封装：SELECT fn(...) AS v */
export async function rpc<T = unknown>(
  db: PGlite, role: Role, uid: string | null, call: string, params: unknown[] = [],
): Promise<T> {
  const rows = await ok<{ v: T }>(db, role, uid, `SELECT ${call} AS v`, params)
  return rows[0].v
}

/** 超级用户直接执行（造数据、读真相） */
export async function su<T = Record<string, unknown>>(db: PGlite, sql: string, params: unknown[] = []): Promise<T[]> {
  return ok<T>(db, 'postgres', null, sql, params)
}

/** 登记一个平台账号（auth.users），返回 sub */
export async function makeUser(db: PGlite, sub: string, email?: string): Promise<string> {
  await su(db, `INSERT INTO auth.users (sub, email) VALUES ($1, $2) ON CONFLICT (sub) DO NOTHING`, [sub, email ?? `${sub}@example.test`])
  return sub
}

/** 权限不足 / RLS 拒绝的 SQLSTATE */
export const DENIED = ['42501'] as const
