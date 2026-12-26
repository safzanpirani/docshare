import { $, button, clock, el, iconButton, segmented, toast } from '../ui.js'
import { fallback } from '../view.js'

const typing = () => /^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)

// Shows the message when the browser cannot play the file. A lost connection
// keeps the player and its place instead. While loading, browsers report that
// as "not supported" too, so a file that has opened before is taken as fine.
function guard(m, message) {
  let opened = m.readyState > 0, at = 0, note
  const failed = () => {
    const { code } = m.error
    if (code !== 2 && !(code === 4 && (opened || navigator.onLine === false))) return fallback(message)
    note?.remove()
    note = el('p', { class: 'note', role: 'alert' }, 'Connection lost. ', button('Try again', () => {
      const { paused, playbackRate } = m
      at = m.currentTime || at
      note.remove()
      m.load() // forgets the place and the speed
      m.playbackRate = playbackRate
      if (!paused) m.play().catch(() => {})
    }))
    $('stage').prepend(note)
  }
  m.addEventListener('loadedmetadata', () => {
    opened = true
    if (at) m.currentTime = at
    at = 0
  })
  m.addEventListener('error', failed)
  if (m.error) failed()
  return m.isConnected
}

export function video(cfg) {
  const v = $('media')
  const FRAME = 1 / 30
  const step = (d) => { v.pause(); v.currentTime = Math.max(0, Math.min(v.duration || 0, v.currentTime + d * FRAME)) }
  const speed = segmented('Speed', [['0.5', '0.5×'], ['1', '1×'], ['1.5', '1.5×'], ['2', '2×']], '1', (k) => { v.playbackRate = Number(k) })
  const save = button('Save frame', () => {
    const c = el('canvas', { width: v.videoWidth, height: v.videoHeight })
    c.getContext('2d').drawImage(v, 0, 0)
    c.toBlob((blob) => download(blob, `${cfg.name.replace(/\.\w+$/, '')} ${clock(v.currentTime).replace(/:/g, '.')}.png`), 'image/png')
  })
  const pip = document.pictureInPictureEnabled && button('Small window', () => (
    document.pictureInPictureElement ? document.exitPictureInPicture() : v.requestPictureInPicture()
  ).catch(() => toast('Play the video first')))
  const tools = $('tools')
  tools.replaceChildren(speed, iconButton('prev', 'One frame back', () => step(-1)), iconButton('next', 'One frame on', () => step(1)),
    el('span', { class: 'gap' }), save, ...(pip ? [pip] : []))
  tools.hidden = false

  const facts = () => {
    if (v.videoWidth) $('fact').textContent = `${v.videoWidth} × ${v.videoHeight}, ${clock(v.duration)}`
    else if (v.readyState) {
      // Sound without a picture: the browser lacks the video codec.
      tools.hidden = true
      $('stage').prepend(el('p', { class: 'note' }, 'This browser can play only the sound of this video. Download it to see the picture.'))
    }
    if (v.videoWidth) { v.width = v.videoWidth; v.height = v.videoHeight }
  }
  if (!guard(v, 'This browser cannot play this video. Download it and try VLC or QuickTime.')) return
  if (v.readyState) facts()
  else v.addEventListener('loadedmetadata', facts, { once: true })

  addEventListener('keydown', (e) => {
    if (typing() || e.metaKey || e.ctrlKey || e.altKey) return
    const act = {
      ' ': () => (document.activeElement === v || document.activeElement?.tagName === 'BUTTON' ? false : v.paused ? v.play() : v.pause()),
      ArrowLeft: () => document.activeElement === v ? false : (v.currentTime -= 5), ArrowRight: () => document.activeElement === v ? false : (v.currentTime += 5),
      ',': () => step(-1), '.': () => step(1), m: () => (v.muted = !v.muted),
      f: () => (document.fullscreenElement ? document.exitFullscreen() : v.requestFullscreen?.()),
    }[e.key]
    if (act && act() !== false) e.preventDefault()
  })
}

export function download(blob, name) {
  const url = URL.createObjectURL(blob)
  const a = el('a', { href: url, download: name })
  document.body.append(a)
  a.click()
  a.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

const DECODE_MAX = 40 * 1024 * 1024

export async function audio(cfg) {
  const a = $('media')
  const tools = $('tools')
  tools.replaceChildren(segmented('Speed', [['0.75', '0.75×'], ['1', '1×'], ['1.5', '1.5×'], ['2', '2×']], '1', (k) => { a.playbackRate = Number(k) }))
  tools.hidden = false
  if (!guard(a, 'This browser cannot play this kind of audio.')) return
  const facts = () => { $('fact').textContent = clock(a.duration) }
  if (a.readyState) facts()
  else a.addEventListener('loadedmetadata', facts, { once: true })
  addEventListener('keydown', (e) => {
    if (typing() || e.metaKey || e.ctrlKey || document.activeElement === a) return
    if (e.key === ' ' && document.activeElement?.tagName !== 'BUTTON') { e.preventDefault(); a.paused ? a.play() : a.pause() }
    if (e.key === 'ArrowLeft') a.currentTime -= 5
    if (e.key === 'ArrowRight') a.currentTime += 5
  })
  if (cfg.size > DECODE_MAX || !window.OfflineAudioContext) return
  // Only decoration: the player works without it.
  await waveform(cfg, a).catch(console.error)
}

async function waveform(cfg, a) {
  // Decoding at 8 kHz mono is enough to draw and keeps an hour under 60 MB.
  const bytes = await (await fetch(`${cfg.path}?raw=1`)).arrayBuffer()
  const sound = await new OfflineAudioContext(1, 1, 8000).decodeAudioData(bytes)
  const data = sound.getChannelData(0)
  const canvas = $('wave')
  canvas.hidden = false
  const styles = getComputedStyle(document.documentElement)
  let bars = []
  const measure = () => {
    const dpr = devicePixelRatio || 1
    canvas.width = canvas.clientWidth * dpr
    canvas.height = canvas.clientHeight * dpr
    const n = Math.floor(canvas.clientWidth / 4), size = data.length / n
    let top = 0.01
    bars = Array.from({ length: n }, (_, i) => {
      let peak = 0
      const to = Math.min(data.length, Math.floor((i + 1) * size)), skip = Math.max(1, Math.floor(size / 2000))
      for (let s = Math.floor(i * size); s < to; s += skip) peak = Math.max(peak, Math.abs(data[s]))
      top = Math.max(top, peak)
      return peak
    }).map((p) => p / top)
    draw()
  }
  const draw = () => {
    const c = canvas.getContext('2d'), dpr = devicePixelRatio || 1, h = canvas.clientHeight
    c.setTransform(dpr, 0, 0, dpr, 0, 0)
    c.clearRect(0, 0, canvas.clientWidth, h)
    const at = (a.currentTime / (a.duration || sound.duration)) * bars.length
    const on = styles.getPropertyValue('--accent'), off = styles.getPropertyValue('--line')
    bars.forEach((b, i) => {
      c.fillStyle = i < at ? on : off
      const tall = Math.max(3, b * (h - 4))
      c.beginPath(); c.roundRect(i * 4, (h - tall) / 2, 2.5, tall, 1.25); c.fill()
    })
  }
  const loop = () => { draw(); if (!a.paused) requestAnimationFrame(loop) }
  a.addEventListener('play', loop)
  a.addEventListener('seeked', draw)
  const seek = (e) => { a.currentTime = Math.max(0, Math.min(1, e.offsetX / canvas.clientWidth)) * (a.duration || sound.duration); draw() }
  canvas.addEventListener('pointerdown', (e) => { canvas.setPointerCapture(e.pointerId); seek(e) })
  canvas.addEventListener('pointermove', (e) => { if (e.buttons) seek(e) })
  new ResizeObserver(measure).observe(canvas)
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', draw)
}
