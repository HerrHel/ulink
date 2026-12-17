// @vitest-environment-options {"url":"https://video.example/watch?v=1"}
import { describe, it, expect, beforeEach } from 'vitest'
// @ts-expect-error 扩展注入函数仅供浏览器直接加载
import { readVisibleCaptions } from '../../../extension/visible-captions.js'

class FakeVTTCue {
  text: string
  constructor(text: string) {
    this.text = text
  }
  getCueAsHTML() {
    const div = document.createElement('div')
    div.textContent = this.text
    return div
  }
}

beforeEach(() => {
  document.head.innerHTML = '<meta name="description" content="视频简介内容">'
  document.title = '测试视频标题'
  document.body.innerHTML = ''
  Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
  ;(globalThis as Record<string, unknown>).VTTCue = FakeVTTCue
})

describe('extension/visible-captions.js — 可见字幕读取', () => {
  it('URL 不匹配、页面不可见或无可见视频播放器时返回 null', () => {
    expect(readVisibleCaptions('https://video.example/other')).toBeNull()
    expect(readVisibleCaptions(location.href)).toBeNull()

    const hiddenVideo = document.createElement('video')
    Object.defineProperty(hiddenVideo, 'checkVisibility', { value: () => false })
    document.body.appendChild(hiddenVideo)
    expect(readVisibleCaptions(location.href)).toBeNull()
  })

  it('从展示中的 textTracks 与可见播放器字幕节点收集并去重字幕', () => {
    const video = document.createElement('video')
    Object.defineProperty(video, 'checkVisibility', { value: () => true })
    Object.defineProperty(video, 'textTracks', {
      value: [
        { mode: 'disabled', activeCues: [new FakeVTTCue('不显示轨道')] },
        { mode: 'showing', activeCues: [new FakeVTTCue('第一句字幕'), new FakeVTTCue('第一句字幕')] },
      ],
    })
    document.body.appendChild(video)

    const panelCue = document.createElement('div')
    panelCue.className = 'bpx-player-subtitle-panel-text'
    panelCue.innerText = '第二句字幕'
    Object.defineProperty(panelCue, 'checkVisibility', { value: () => true })
    document.body.appendChild(panelCue)

    const hiddenPanelCue = document.createElement('div')
    hiddenPanelCue.className = 'ytp-caption-segment'
    hiddenPanelCue.innerText = '隐藏字幕不应采集'
    Object.defineProperty(hiddenPanelCue, 'checkVisibility', { value: () => false })
    document.body.appendChild(hiddenPanelCue)

    const result = readVisibleCaptions(location.href)
    expect(result).toEqual({
      text: '第一句字幕\n第二句字幕',
      title: '测试视频标题',
      description: '视频简介内容',
    })
  })
})
