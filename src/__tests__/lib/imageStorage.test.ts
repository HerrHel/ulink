import { describe, it, expect } from 'vitest'
import {
  GROUP_IMAGES_BUCKET,
  groupImagePath,
  extractGroupImagePaths,
  isGroupImageUrl,
  CB_GROUP_IMAGES_PUBLIC_PREFIX,
} from '../../lib/imageStorage.js'

describe('imageStorage 纯函数', () => {
  it('groupImagePath 拼接 userId/groupId/filename', () => {
    expect(groupImagePath('u1', 'g1', 'a.webp')).toBe('u1/g1/a.webp')
  })

  it('bucket 名为 group-images', () => {
    expect(GROUP_IMAGES_BUCKET).toBe('group-images')
  })

  describe('extractGroupImagePaths', () => {
    it('从 public URL 提取对象路径', () => {
      const html = '<p><img src="https://abc.supabase.co/storage/v1/object/public/group-images/u1/g1/1.webp" alt=""></p>'
      expect(extractGroupImagePaths(html)).toEqual(['u1/g1/1.webp'])
    })

    it('多张图片按出现顺序提取', () => {
      const html = [
        '<img src="https://x.co/storage/v1/object/public/group-images/u1/g1/1.jpg">',
        '<img src="https://x.co/storage/v1/object/public/group-images/u1/g1/2.png">',
      ].join('')
      expect(extractGroupImagePaths(html)).toEqual(['u1/g1/1.jpg', 'u1/g1/2.png'])
    })

    it('忽略非本 bucket 的图片', () => {
      const html = '<img src="https://x.co/other/1.jpg"><img src="https://x.co/storage/v1/object/public/group-images/u1/g1/ok.webp">'
      expect(extractGroupImagePaths(html)).toEqual(['u1/g1/ok.webp'])
    })

    it('空/无图片返回空数组', () => {
      expect(extractGroupImagePaths('')).toEqual([])
      expect(extractGroupImagePaths('<p>no image</p>')).toEqual([])
    })

    it('URL 编码路径解码还原', () => {
      const html = '<img src="https://x.co/storage/v1/object/public/group-images/u1/g1/%E4%B8%AD.webp">'
      expect(extractGroupImagePaths(html)).toEqual(['u1/g1/中.webp'])
    })
  })
})

// Supabase 退役 P3-e（2026-11-29）：编辑器只把 isGroupImageUrl 放行的 <img> 解析成图片节点，
// 不放行的会在打开笔记时被丢弃。旧 Supabase 图片 URL 的识别是**有意保留**的只读兼容
// （纯本地、从未同步的旧笔记无法审计），不是遗留代码——删掉会让这类笔记静默丢图。
describe('isGroupImageUrl 白名单', () => {
  it('放行 CloudBase group-images 公开 URL', () => {
    expect(CB_GROUP_IMAGES_PUBLIC_PREFIX).not.toBe('')
    expect(isGroupImageUrl(CB_GROUP_IMAGES_PUBLIC_PREFIX + 'u1/g1/a.webp')).toBe(true)
  })
  it('放行历史 Supabase group-images 公开 URL（任意项目 ref）', () => {
    expect(isGroupImageUrl('https://abcdefghijklmnopqrst.supabase.co/storage/v1/object/public/group-images/u1/g1/a.webp')).toBe(true)
  })
  it('拒绝其它 bucket、其它域名与 favicon 类图片', () => {
    expect(isGroupImageUrl('https://abc.supabase.co/storage/v1/object/public/avatars/u1/a.webp')).toBe(false)
    expect(isGroupImageUrl('https://evil.example/storage/v1/object/public/group-images/u1/a.webp')).toBe(false)
    expect(isGroupImageUrl('https://abc.supabase.co.evil.example/storage/v1/object/public/group-images/a.webp')).toBe(false)
    expect(isGroupImageUrl('https://www.google.com/s2/favicons?domain=x.com')).toBe(false)
    expect(isGroupImageUrl('')).toBe(false)
  })
})
