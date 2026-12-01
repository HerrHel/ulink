/**
 * consume_rate_limit 过期清理口径守卫（2026-12-01）
 *
 * 事故：20261022000037 把清理写成 `WHERE window_start < now() - p_window_secs * 10`，
 * p_window_secs 是**本次调用者**的窗口，DELETE 却作用于**全表**。60 秒窗口的分钟限流一命中清理，
 * 就把所有超过 10 分钟的行（日额度、月额度、匿名额度、通行证额度）一起删掉，额度约每 10 分钟清零。
 *
 * 守卫：取**最后一个**定义 consume_rate_limit 的迁移，清理语句必须按行自身的 window_secs 判断，
 * 且写入时必须记录 window_secs。以后谁再改这个函数，回到按调用方窗口删全表就会红。
 */
import { readdirSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const dir = resolve(process.cwd(), 'cloudbase/migrations')
const DEF = /CREATE\s+OR\s+REPLACE\s+FUNCTION\s+public\.consume_rate_limit\s*\(/i

function latestDefinition(): { file: string; body: string } {
  const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort()
  let found: { file: string; body: string } | null = null
  for (const f of files) {
    const sql = readFileSync(resolve(dir, f), 'utf8')
    const m = DEF.exec(sql)
    if (!m) continue
    // 取函数体：从定义处到下一个 `$$;`
    const start = m.index
    const end = sql.indexOf('$$;', sql.indexOf('$$', start) + 2)
    found = { file: f, body: sql.slice(start, end) }
  }
  if (!found) throw new Error('未找到 consume_rate_limit 的定义')
  return found
}

describe('consume_rate_limit 清理口径', () => {
  it('最新定义按行自身窗口清理，而不是按调用方窗口删全表', () => {
    const { file, body } = latestDefinition()
    const del = /DELETE\s+FROM\s+private\.rate_limit_counters([\s\S]*?);/i.exec(body)
    expect(del, `${file} 缺少清理语句`).not.toBeNull()
    const where = del![1]
    expect(where, `${file} 的清理条件必须引用行自身的 window_secs`).toMatch(/\bwindow_secs\b/)
    expect(where, `${file} 的清理条件不得使用调用方的 p_window_secs`).not.toMatch(/\bp_window_secs\b/)
  })

  it('写入与更新都记录本行的 window_secs', () => {
    const { file, body } = latestDefinition()
    expect(body, `${file} INSERT 未写入 window_secs`).toMatch(/INSERT\s+INTO\s+private\.rate_limit_counters[^;]*window_secs/i)
    expect(body, `${file} ON CONFLICT 未更新 window_secs`).toMatch(/window_secs\s*=\s*p_window_secs/i)
  })
})
