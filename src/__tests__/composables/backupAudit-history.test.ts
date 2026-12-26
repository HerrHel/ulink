/**
 * 备份恢复审查（2026-12-26）· 私密空间本机版本历史读失败后的写入
 *
 * 断言的是**现状**：用例通过 = 描述的行为存在。
 */
import { describe, it, expect, vi } from 'vitest'

const key = vi.hoisted(() => ({ current: null as { key: CryptoKey; kid: string } | null }))
vi.mock('../../lib/vaultKeyRing.js', async (orig) => ({
  ...(await orig<typeof import('../../lib/vaultKeyRing.js')>()),
  getVaultKeyForPersist: () => key.current,
}))

import { appendVaultHistory, readVaultHistory } from '../../stores/vaultHistory.js'
import { generateVdek } from '../../lib/vaultCrypto.js'

const gen = async () => { const v = await generateVdek(); v.raw.fill(0); return { key: v.key, kid: v.kid } }

describe('私密空间版本历史', () => {
  it('用另一把钥匙打不开的旧历史保留着，换回原钥匙还能看到', async () => {
    const a = await gen(), b = await gen()
    key.current = a
    await appendVaultHistory('x', { id: 1, data: { title: '很早的版本' }, created_at: '1' }, 10)
    await appendVaultHistory('x', { id: 2, data: { title: '较早的版本' }, created_at: '2' }, 10)
    expect(await readVaultHistory('x')).toHaveLength(2)

    key.current = b
    expect(await readVaultHistory('x')).toEqual([])
    await appendVaultHistory('x', { id: 3, data: { title: '新版本' }, created_at: '3' }, 10)

    key.current = a
    expect(await readVaultHistory('x')).toHaveLength(2)
    key.current = b
    expect(await readVaultHistory('x')).toHaveLength(1)
  })
})
