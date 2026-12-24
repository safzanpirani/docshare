import { $, button, copyText, el, iconButton, segmented, toast } from '../ui.js'
import { fallback } from '../view.js'

// Zoom by resizing the picture inside a scrolling box, so scrollbars, trackpads
// and momentum behave as everywhere else. Phones pinch the page itself.
export function image(cfg) {
  const img = $('media'), box = img.parentElement
  let zoom = 0 // 0 = fit
  const percent = el('output')
  const fitScale = () => Math.min(1, box.clientWidth / img.naturalWidth, box.clientHeight / img.naturalHeight)
  const label = () => { percent.textContent = `${Math.round((zoom || fitScale()) * 100)}%` }

  function set(next, x = box.clientWidth / 2, y = box.clientHeight / 2) {
    const before = zoom || fitScale()
    const r = img.getBoundingClientRect(), b = box.getBoundingClientRect()
    const px = (b.left + x - r.left) / r.width, py = (b.top + y - r.top) / r.height
    zoom = next && Math.min(16, Math.max(0.05, next))
    box.classList.toggle('zoomed', zoom > 0)
    img.style.width = zoom ? `${img.naturalWidth * zoom}px` : ''
    img.style.height = zoom ? `${img.naturalHeight * zoom}px` : ''
    img.style.imageRendering = zoom >= 3 ? 'pixelated' : ''
    if (zoom && zoom !== before) {
      const n = img.getBoundingClientRect()
      box.scrollLeft += n.left + px * n.width - b.left - x
      box.scrollTop += n.top + py * n.height - b.top - y
    }
    seg.set(!zoom ? 'fit' : zoom === 1 ? 'full' : '')
    label()
  }
  const seg = segmented('Size', [['fit', 'Fit'], ['full', '100%']], 'fit', (k) => set(k === 'fit' ? 0 : 1))

  function ready() {
    if (!img.naturalWidth) return
    // An SVG without a size reports the browser's default; its size says nothing.
    if (cfg.ext !== 'svg') $('fact').textContent = `${img.naturalWidth} × ${img.naturalHeight}`
    if (/jpe?g|bmp/.test(cfg.ext)) box.classList.add('solid')
    const copyable = window.ClipboardItem && cfg.size < 20e6
    const copy = copyable && button('Copy picture', async () => {
      // The clipboard takes PNG only.
      const png = new Promise((done, fail) => {
        const c = el('canvas', { width: img.naturalWidth, height: img.naturalHeight })
        c.getContext('2d').drawImage(img, 0, 0)
        c.toBlob((b) => (b ? done(b) : fail(new Error('encode'))), 'image/png')
      })
      try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]); toast('Picture copied') } catch { copyText(`${cfg.url}?raw=1`, 'Link to the picture copied') }
    })
    const tools = $('tools')
    tools.replaceChildren(seg, iconButton('minus', 'Smaller', () => set((zoom || fitScale()) / 1.5)), percent, iconButton('plus', 'Larger', () => set((zoom || fitScale()) * 1.5)),
      el('span', { class: 'gap' }), ...(copy ? [copy] : []))
    tools.hidden = false
    label()
  }
  if (img.complete && img.naturalWidth) ready()
  else if (img.complete && cfg.size) return fallback('This browser cannot show this kind of picture.')
  else img.addEventListener('load', ready, { once: true })
  img.addEventListener('error', () => fallback('This browser cannot show this kind of picture.'))

  box.addEventListener('wheel', (e) => {
    if (!e.ctrlKey && !e.metaKey) return // plain scrolling pans
    e.preventDefault()
    const b = box.getBoundingClientRect()
    set((zoom || fitScale()) * Math.exp(-e.deltaY / 150), e.clientX - b.left, e.clientY - b.top)
  }, { passive: false })

  let drag, moved = 0
  box.addEventListener('pointerdown', (e) => {
    if (e.button || e.pointerType !== 'mouse') return
    moved = 0
    drag = { x: e.clientX, y: e.clientY, l: box.scrollLeft, t: box.scrollTop }
    if (zoom) { e.preventDefault(); box.setPointerCapture(e.pointerId); box.classList.add('dragging') }
  })
  box.addEventListener('pointermove', (e) => {
    if (!drag) return
    moved = Math.max(moved, Math.hypot(e.clientX - drag.x, e.clientY - drag.y))
    if (zoom) { box.scrollLeft = drag.l - e.clientX + drag.x; box.scrollTop = drag.t - e.clientY + drag.y }
  })
  box.addEventListener('pointerup', (e) => {
    if (!drag) return
    drag = undefined
    box.classList.remove('dragging')
    if (moved > 4) return
    const b = box.getBoundingClientRect(), r = img.getBoundingClientRect()
    if (e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom) return
    // A small picture already shows at full size; the click then enlarges it.
    set(zoom ? 0 : fitScale() < 1 ? 1 : 2, e.clientX - b.left, e.clientY - b.top)
  })
  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey) return
    if (e.key === '+' || e.key === '=') set((zoom || fitScale()) * 1.5)
    if (e.key === '-') set((zoom || fitScale()) / 1.5)
    if (e.key === '0') set(0)
    if (e.key === '1') set(1)
  })
}
