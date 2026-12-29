import { expect, it, vi } from 'vitest'
import { isDarkInvertSite } from '../../utils.js'
import { getCachedIconInvert, setCachedIconInvert } from '../../lib/iconAnalyzer.js'

it('渲染未加载图标时不启动额外图片请求', () => {
  const image = vi.fn(function () {})
  vi.stubGlobal('Image', image)
  try {
    for (let i = 0; i < 100; i++) isDarkInvertSite('https://example.org', 'https://icons.example.org/' + i)
    expect(image).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('立即限制缓存容量，不保留内联图片、临时地址和超长网址', () => {
  for (let i = 0; i <= 500; i++) setCachedIconInvert('icon-' + i, true)
  expect(getCachedIconInvert('icon-0')).toBeUndefined()
  expect(getCachedIconInvert('icon-1')).toBe(true)
  for (const url of ['data:image/png;base64,aaa', 'blob:test', 'x'.repeat(513)]) {
    setCachedIconInvert(url, true)
    expect(getCachedIconInvert(url)).toBeUndefined()
  }
})
