/**
 * deepMediaMime.test.ts — 上传类型必须落在 deep-media 存储桶白名单内
 * （2026-12-27：视频抽出的音轨标成 audio/mp3，被存储拒收，导入视频整条失败）
 */
import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'

const upload = vi.fn(async (_path: string, _body: File, _opts?: Record<string, unknown>) => ({}))
vi.mock('../../lib/cloudbase.js', () => ({
  isCloudBaseConfigured: true,
  getCbStorage: async () => ({ upload, getPublicUrl: () => ({ data: { publicUrl: 'https://x.test/f' } }) }),
}))

import { uploadDeepMediaFile } from '../../lib/ai/deepMediaUpload.js'

const sql = readFileSync('cloudbase/migrations/20261101000001_deep_media_storage.sql', 'utf8')
const ALLOWED = [...sql.slice(sql.indexOf('ARRAY['), sql.indexOf(']', sql.indexOf('ARRAY['))).matchAll(/'([^']+)'/g)].map((m) => m[1])

describe('deep-media 上传类型', () => {
  it.each([
    ['a_audio.mp3', 'audio/mp3', 'audio/mpeg'],
    ['rec.m4a', 'audio/x-m4a', 'audio/mp4'],
    ['clip.m4v', 'video/x-m4v', 'video/mp4'],
    ['noext.mp4', '', 'video/mp4'],
    ['p.png', 'image/png', 'image/png'],
  ])('%s（%s）按 %s 上传', async (name, type, want) => {
    upload.mockClear()
    await uploadDeepMediaFile(new File(['x'], name, { type }), 'u1')
    const [, body, opts] = upload.mock.calls[0]
    // 存储 SDK 可能读 File 自带的类型，两处都要对
    expect([body.type, opts?.contentType]).toEqual([want, want])
    expect(ALLOWED).toContain(want)
  })
})
