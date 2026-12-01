/**
 * dbApi — 统一数据访问入口（超薄）
 *
 * CloudBase 的 RdbBuilder 刻意做成 supabase-js 同形链式（select/eq/order/single/
 * upsert 等，见 cloudbase.ts 的类型面），调用侧统一写 dbFrom(t) / dbRpc(f, args)。
 *
 * 2026-11-29（Supabase 退役 P3-c，docs/SUPABASE_RETIREMENT.md）：删除 Supabase 分支，
 * 返回类型从 supabase-js 推导改为 cloudbase.ts 自有的 RdbBuilder。行类型默认 any，
 * 与原 supabase-js 无类型客户端（未传 Database 泛型）的语义一致，调用侧零改动；
 * 需要精确类型的调用点可显式传泛型 dbFrom<Row>(t)。
 */
import { getCbDb, type RdbBuilder } from './cloudbase.js'

/** 统一 from() */
export function dbFrom<T = any>(table: string): RdbBuilder<T> {
  return getCbDb().from<T>(table)
}

/** 统一 rpc()（await 后得 { data, error }） */
export function dbRpc<T = any>(fn: string, args?: Record<string, unknown>): RdbBuilder<T> {
  return getCbDb().rpc<T>(fn, args)
}
