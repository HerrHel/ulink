import type { PGlite } from '@electric-sql/pglite'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { makeUser, openDb, rpc, run, su } from './harness'

let db: PGlite
const call = <T = any>(uid: string, sql: string, params: unknown[] = []) =>
  rpc<T>(db, 'authenticated', uid, sql, params)

function makeSessionPayload(id: string, updatedAt: number, opts: { deletedAt?: number; title?: string } = {}) {
  return {
    id,
    title: opts.title ?? `会话 ${id}`,
    turns: opts.deletedAt ? [] : [{ id: `t-${id}`, role: 'user', content: 'hello', timestamp: updatedAt }],
    createdAt: updatedAt,
    updatedAt,
    deletedAt: opts.deletedAt ?? null,
  }
}

beforeAll(async () => {
  db = await openDb()
  await makeUser(db, 'free-u')
  await makeUser(db, 'pro-u')
  await makeUser(db, 'banned-u')
  await su(
    db,
    `INSERT INTO entitlements (user_id, plan_id, status, expires_at)
     VALUES ('pro-u', 'plus_monthly', 'active', now() + interval '30 days')`,
  )
  await su(
    db,
    `INSERT INTO user_security (user_id, banned_until)
     VALUES ('banned-u', now() + interval '7 days')`,
  )
})

afterAll(async () => {
  await db?.close()
})

describe('ai_chat_sessions & ai_user_profiles 云同步契约', () => {
  it('未登录/匿名禁止直查表与调用 RPC', async () => {
    expect((await run(db, 'anon', null, `SELECT ai_sync_pull(0)`)).error?.code).toBe('42501')
    expect((await run(db, 'authenticated', 'free-u', `SELECT * FROM ai_chat_sessions`)).error?.code).toBe('42501')
    expect((await run(db, 'authenticated', 'free-u', `SELECT * FROM ai_user_profiles`)).error?.code).toBe('42501')
    expect(await call('free-u', `ai_sync_pull(0)`)).toMatchObject({
      maxSessions: 10,
      sessions: [],
      profile: null,
    })
    expect(await call('pro-u', `ai_sync_pull(0)`)).toMatchObject({
      maxSessions: 50,
    })
  })

  it('封禁用户禁止推送（ai_sync_push 返回 banned）', async () => {
    const res = await call('banned-u', `ai_sync_push($1::jsonb, NULL)`, [
      JSON.stringify([makeSessionPayload('s-ban', 100)]),
    ])
    expect(res).toEqual({ error: 'banned' })
  })

  it('跨账号严格隔离 + 增量游标 + 软删墓碑传播 + 防旧快照复活', async () => {
    const push1 = await call('free-u', `ai_sync_push($1::jsonb, $2::jsonb)`, [
      JSON.stringify([
        makeSessionPayload('s1', 1000, { title: '第一条' }),
        makeSessionPayload('s2', 2000, { title: '第二条' }),
      ]),
      JSON.stringify({
        version: 1,
        entries: [{ id: 'm1', kind: 'explicit', text: '不推荐付费工具', createdAt: 1000, updatedAt: 1000 }],
        tombstones: [],
        clearedAt: 0,
        updatedAt: 1000,
      }),
    ])
    expect(push1.ok).toBe(true)
    expect(push1.maxSessions).toBe(10)
    const c1 = Number(push1.cursor)
    expect(c1).toBeGreaterThan(0)

    // pro-u 绝对看不到 free-u 的对话与记忆
    const proPull = await call('pro-u', `ai_sync_pull(0)`)
    expect(proPull.sessions).toEqual([])
    expect(proPull.profile).toBeNull()

    // free-u 全量拉取
    const pullAll = await call('free-u', `ai_sync_pull(0)`)
    expect(pullAll.sessions).toHaveLength(2)
    expect(pullAll.profile.entries).toHaveLength(1)

    // 增量游标无变更时只返回空数组且 profile 为 null
    const pullInc = await call('free-u', `ai_sync_pull($1)`, [c1])
    expect(pullInc.sessions).toEqual([])
    expect(pullInc.profile).toBeNull()

    // 删除 s1（写入 deletedAt 墓碑）
    const delRes = await call('free-u', `ai_sync_push($1::jsonb, NULL)`, [
      JSON.stringify([makeSessionPayload('s1', 3000, { deletedAt: 3000 })]),
    ])
    expect(delRes.ok).toBe(true)

    // 仅改标题（不动 updatedAt）时，title 更新仍可落库且 updatedAt 保持 2000
    const renameRes = await call('free-u', `ai_sync_push($1::jsonb, NULL)`, [
      JSON.stringify([{ ...makeSessionPayload('s2', 2000, { title: '重命名后的第二条' }), titleUpdatedAt: 3500 }]),
    ])
    expect(renameRes.ok).toBe(true)
    const pullRenamed = await call('free-u', `ai_sync_pull($1)`, [c1])
    const s2Row = pullRenamed.sessions.find((s: any) => s.id === 's2')
    expect(s2Row.title).toBe('重命名后的第二条')
    expect(s2Row.updatedAt).toBe(2000)
    expect(s2Row.titleUpdatedAt).toBe(3500)

    // 旧时间戳的存活重推不得复活已删的 s1
    await call('free-u', `ai_sync_push($1::jsonb, NULL)`, [
      JSON.stringify([makeSessionPayload('s1', 1500, { title: '旧设备复活' })]),
    ])
    const pullAfter = await call('free-u', `ai_sync_pull($1)`, [c1])
    const s1Row = pullAfter.sessions.find((s: any) => s.id === 's1')
    expect(s1Row.deletedAt).toBe(3000)
    expect(s1Row.turns).toEqual([])
  })

  it('套餐分层上限：免费保留最新 10 个活跃会话，PRO 可保留超过 10 个', async () => {
    const batch12 = Array.from({ length: 12 }, (_, i) =>
      makeSessionPayload(`free-${i + 1}`, 10_000 + i * 10),
    )
    const rFree = await call('free-u', `ai_sync_push($1::jsonb, NULL)`, [JSON.stringify(batch12)])
    expect(rFree.ok).toBe(true)
    expect(rFree.maxSessions).toBe(10)
    // 原有 s2(2000) + free-1..12 共 13 个活跃 -> 淘汰最旧 3 个（s2, free-1, free-2）
    expect(rFree.prunedIds.sort()).toEqual(['free-1', 'free-2', 's2'].sort())
    const freePull = await call('free-u', `ai_sync_pull(0)`)
    const activeFree = freePull.sessions.filter((s: any) => !s.deletedAt)
    expect(activeFree).toHaveLength(10)

    const batch15 = Array.from({ length: 15 }, (_, i) =>
      makeSessionPayload(`pro-${i + 1}`, 20_000 + i * 10),
    )
    const rPro = await call('pro-u', `ai_sync_push($1::jsonb, NULL)`, [JSON.stringify(batch15)])
    expect(rPro.ok).toBe(true)
    expect(rPro.maxSessions).toBe(50)
    expect(rPro.prunedIds).toEqual([])
    const proPull = await call('pro-u', `ai_sync_pull(0)`)
    expect(proPull.sessions.filter((s: any) => !s.deletedAt)).toHaveLength(15)
  })

  it('个人记忆更新冲突检测（profileConflict）与 ai_sync_wipe 清空', async () => {
    const pNew = await call('pro-u', `ai_sync_push('[]'::jsonb, $1::jsonb)`, [
      JSON.stringify({
        version: 1,
        entries: [{ id: 'p1', kind: 'explicit', text: '新规则', createdAt: 5000, updatedAt: 5000 }],
        tombstones: [],
        clearedAt: 0,
        updatedAt: 5000,
      }),
    ])
    expect(pNew.profileConflict).toBe(false)

    // 另一设备带旧 updatedAt 推送不得覆盖新版本
    const pOld = await call('pro-u', `ai_sync_push('[]'::jsonb, $1::jsonb)`, [
      JSON.stringify({
        version: 1,
        entries: [{ id: 'p0', kind: 'explicit', text: '旧规则', createdAt: 4000, updatedAt: 4000 }],
        tombstones: [],
        clearedAt: 0,
        updatedAt: 4000,
      }),
    ])
    expect(pOld.profileConflict).toBe(true)
    const pulled = await call('pro-u', `ai_sync_pull(0)`)
    expect(pulled.profile.entries.map((e: any) => e.id)).toEqual(['p1'])

    // ai_sync_wipe 清空云端会话与记忆
    const wiped = await call('pro-u', `ai_sync_wipe('all')`)
    expect(wiped.ok).toBe(true)
    const afterWipe = await call('pro-u', `ai_sync_pull(0)`)
    expect(afterWipe.sessions).toEqual([])
    expect(afterWipe.profile).toBeNull()
  })
})
