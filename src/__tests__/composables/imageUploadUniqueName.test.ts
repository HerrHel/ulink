/**
 * 回归：同一篇笔记连续粘贴两张截图时上传路径撞名。
 *
 * 浏览器粘贴位图的 File.name 固定为 `image.png`，压缩后变 `image.webp`，
 * 旧实现直接拼成 `<uid>/<gid>/image.webp` 并以 upsert:false 上传 →
 * 第二张要么上传失败、要么覆盖第一张。修复后每次上传都带唯一后缀，
 * 且保留原名可读部分，删除清理（按 notes 路径 + 按组前缀）不受影响。
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const hoist = vi.hoisted(() => ({
  uploads: [] as string[],
  inserted: [] as string[],
  toasts: [] as string[],
}))

// 存储层统一钉到 CloudBase 分支的假 storage（两种后端形态共用同一桩）
vi.mock('../../lib/cloudbase.js', async (importOriginal) => {
  const mod = await importOriginal<Record<string, unknown>>()
  const fakeStorage = {
    upload: vi.fn(async (path: string) => {
      // 模拟 upsert:false 语义：同路径第二次上传报错
      if (hoist.uploads.includes(path)) return { error: new Error('The resource already exists') }
      hoist.uploads.push(path)
      return { error: null }
    }),
    getPublicUrl: vi.fn(async (path: string) => ({
      data: { publicUrl: `https://test-env.api.tcloudbasegateway.com/v1/storages/object/public/group-images/${encodeURI(path)}` },
    })),
  }
  return {
    ...mod,
    isCloudBaseBackend: () => true,
    isCloudBaseConfigured: true,
    getCbStorage: () => fakeStorage,
  }
})

vi.mock('../../composables/domain/useSyncHistory.js', () => ({ _getUserId: () => 'u1' }))

vi.mock('../../lib/editor.js', () => ({
  EditorManager: {
    get: () => ({}),
    insertImage: (_gid: string, url: string) => { hoist.inserted.push(url) },
  },
}))

vi.mock('../../lib/toast.js', () => ({ toast: (msg: string) => { hoist.toasts.push(msg) } }))

// jsdom 无 canvas：按真实压缩结果的命名规则返回（粘贴截图 → image.webp）
vi.mock('../../lib/imageCompress.js', async (importOriginal) => {
  const mod = await importOriginal<typeof import('../../lib/imageCompress.js')>()
  return {
    ...mod,
    compressImage: vi.fn(async (file: File) => ({
      blob: file,
      name: `${mod.baseName(file.name || 'image')}.webp`,
      width: 800,
      height: 600,
    })),
  }
})

import { uploadAndInsertImage, uploadAndInsertImages } from '../../composables/domain/useImageUpload.js'
import { extractGroupImagePaths, uniqueImageFilename } from '../../lib/imageStorage.js'

function pastedScreenshot(): File {
  return new File([new Uint8Array([1, 2, 3])], 'image.png', { type: 'image/png' })
}

describe('笔记图片上传：同名文件不撞路径', () => {
  beforeEach(() => {
    hoist.uploads.length = 0
    hoist.inserted.length = 0
    hoist.toasts.length = 0
  })

  it('同一笔记两次粘贴截图（同名 image.png），上传路径不同且都成功', async () => {
    expect(await uploadAndInsertImage('g1', pastedScreenshot())).toBe(true)
    expect(await uploadAndInsertImage('g1', pastedScreenshot())).toBe(true)

    expect(hoist.uploads).toHaveLength(2)
    expect(hoist.uploads[0]).not.toBe(hoist.uploads[1])
    expect(hoist.inserted).toHaveLength(2)
    expect(hoist.toasts).toEqual([])
    // 路径仍在本用户本组目录下（按前缀清理可覆盖），且保留原名可读部分与扩展名
    for (const p of hoist.uploads) {
      expect(p.startsWith('u1/g1/')).toBe(true)
      expect(p).toMatch(/^u1\/g1\/image-[a-z0-9]+\.webp$/)
    }
  })

  it('批量粘贴多张同名图片也各自独立', async () => {
    const n = await uploadAndInsertImages('g1', [pastedScreenshot(), pastedScreenshot(), pastedScreenshot()])
    expect(n).toBe(3)
    expect(new Set(hoist.uploads).size).toBe(3)
  })

  it('插入笔记的 URL 仍能被删除清理提取回原上传路径', async () => {
    await uploadAndInsertImage('g1', new File([new Uint8Array([1])], '教程 截图.png', { type: 'image/png' }))
    const html = hoist.inserted.map(u => `<p><img src="${u}" alt=""></p>`).join('')
    expect(extractGroupImagePaths(html)).toEqual(hoist.uploads)
  })
})

describe('uniqueImageFilename', () => {
  it('在扩展名前插入唯一后缀，保留原名', () => {
    const a = uniqueImageFilename('image.webp')
    const b = uniqueImageFilename('image.webp')
    expect(a).toMatch(/^image-[a-z0-9]+\.webp$/)
    expect(a).not.toBe(b)
  })

  it('无扩展名 / 空名 / 带路径分隔符时兜底', () => {
    expect(uniqueImageFilename('photo')).toMatch(/^photo-[a-z0-9]+$/)
    expect(uniqueImageFilename('')).toMatch(/^image-[a-z0-9]+$/)
    expect(uniqueImageFilename('a/b\\c.png')).toMatch(/^c-[a-z0-9]+\.png$/)
  })

  it('过长的原名截断，避免对象路径过长', () => {
    const name = uniqueImageFilename('x'.repeat(300) + '.jpg')
    expect(name.length).toBeLessThan(100)
    expect(name).toMatch(/\.jpg$/)
  })
})
