/**
 * 回放一次全部迁移并落快照；按「桩 + 迁移内容」哈希缓存，迁移不变时跨次运行直接复用。
 */
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import type { TestProject } from 'vitest/node'
import { MIGRATIONS_DIR, STUB_SQL, migrationFiles, replayAll } from './harness'

export default async function setup(project: TestProject) {
  const h = createHash('sha256')
  h.update(readFileSync(STUB_SQL))
  for (const f of migrationFiles()) {
    h.update(f)
    h.update(readFileSync(resolve(MIGRATIONS_DIR, f)))
  }
  const dir = resolve(__dirname, '../../node_modules/.cache/ulink-pg')
  mkdirSync(dir, { recursive: true })
  const snap = resolve(dir, `snapshot-${h.digest('hex').slice(0, 16)}.tar.gz`)
  if (!existsSync(snap)) {
    const t0 = Date.now()
    const db = await replayAll()
    const blob = await db.dumpDataDir('gzip')
    writeFileSync(snap, Buffer.from(await blob.arrayBuffer()))
    await db.close()
    console.log(`[db-contract] ${migrationFiles().length} 个迁移回放完成（${Date.now() - t0}ms），快照 ${snap}`)
  }
  project.provide('pgSnapshot', snap)
}

declare module 'vitest' {
  export interface ProvidedContext {
    pgSnapshot: string
  }
}
