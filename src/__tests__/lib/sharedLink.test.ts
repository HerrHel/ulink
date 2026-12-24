import { describe, it, expect } from 'vitest'
import { parseSharedLink } from '../../lib/sharedLink.js'

describe('parseSharedLink', () => {
  it.each([
    ['【与链小技巧：书签不再丢-哔哩哔哩】 https://b23.tv/AbC123', 'https://b23.tv/AbC123', '与链小技巧：书签不再丢'],
    ['3.58 复制打开抖音，看看【小明的作品】三分钟学会做饭 # 美食 #教程 https://v.douyin.com/abc_-1/ 05/20 Fuy:/', 'https://v.douyin.com/abc_-1/', '三分钟学会做饭'],
    ['【周末去哪玩 - 小红 | 小红书 - 你的生活指南】 😆 xYz 😆 https://www.xiaohongshu.com/discovery/item/1?a=b&c=d', 'https://www.xiaohongshu.com/discovery/item/1?a=b&c=d', '周末去哪玩 - 小红'],
    ['如何看待远程办公？ - 张三的回答 - 知乎\nhttps://www.zhihu.com/question/1/answer/2', 'https://www.zhihu.com/question/1/answer/2', '如何看待远程办公？'],
    ['【淘宝】https://m.tb.cn/h.abc?tk=x 「机械键盘 87 键」', 'https://m.tb.cn/h.abc?tk=x', '机械键盘 87 键'],
  ])('取出网址和标题：%s', (text, url, title) => {
    expect(parseSharedLink(text)).toEqual({ url, title })
  })

  it('没有可信标题时只取网址，不拿套话当标题', () => {
    expect(parseSharedLink('看看这个 https://sspai.com/post/60000')).toEqual({ url: 'https://sspai.com/post/60000', title: '' })
    expect(parseSharedLink('https://xhslink.com/a/x1，复制本条信息打开小红书')).toEqual({ url: 'https://xhslink.com/a/x1', title: '' })
    expect(parseSharedLink('(https://a.com/b).')?.url).toBe('https://a.com/b')
  })

  it('纯网址、域名、普通文字和没打完的网址原样放过', () => {
    for (const s of ['https://a.com/x?y=1', ' https://zh.wikipedia.org/wiki/书签 ', 'github.com', '随便写点', '', '看看 https://', 'javascript:alert(1)']) {
      expect(parseSharedLink(s)).toBeNull()
    }
  })
})
