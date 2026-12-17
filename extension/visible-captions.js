// 独立注入函数。只读当前可见播放器、字幕和已经打开的字幕面板。
export function readVisibleCaptions(expectedUrl) {
  if (window !== window.top || location.href !== expectedUrl || document.visibilityState !== 'visible') return null
  const visible = el => el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })
  const players = Array.from(document.querySelectorAll('video')).filter(visible)
  if (!players.length) return null
  const lines = new Set()
  for (const video of players) {
    for (const track of video.textTracks) {
      if (track.mode !== 'showing') continue
      for (const cue of track.activeCues || []) {
        if (cue instanceof VTTCue) {
          const text = cue.getCueAsHTML().textContent?.trim()
          if (text) lines.add(text)
        }
      }
    }
  }
  const captions = document.querySelectorAll(
    '.bpx-player-subtitle-panel-text, .bili-subtitle-item, .ytp-caption-segment, ytd-transcript-segment-renderer .segment-text',
  )
  for (const el of captions) {
    if (visible(el)) {
      const text = el.innerText?.trim()
      if (text) lines.add(text)
    }
    if (lines.size >= 300) break
  }
  const text = [...lines].join('\n').slice(0, 10000)
  if (!text) return null
  return {
    text,
    title: document.title.slice(0, 300),
    description: (document.querySelector('meta[name="description"]')?.content || '').slice(0, 600),
  }
}
