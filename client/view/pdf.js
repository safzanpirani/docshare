import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.min.mjs'
import workerUrl from 'url:pdfjs-dist/legacy/build/pdf.worker.min.mjs'
import { $, el, iconButton } from '../ui.js'

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl
const MB = 1024 * 1024

export async function pdf(cfg) {
  const url = `${cfg.path}?raw=1`
  // A small file comes in one request; a large one in parts as pages are read.
  const source = cfg.size <= 12 * MB
    ? { data: await (await fetch(url)).arrayBuffer() }
    : { url, rangeChunkSize: 2 * MB, disableAutoFetch: true, disableStream: true }
  const doc = await pdfjs.getDocument({
    ...source, isEvalSupported: false, cMapUrl: `${PDF_FILES}cmaps/`, cMapPacked: true,
    standardFontDataUrl: `${PDF_FILES}standard_fonts/`, wasmUrl: `${PDF_FILES}wasm/`,
  }).promise
  const box = el('div', { class: 'pages' })
  const first = await doc.getPage(1)
  const base = first.getViewport({ scale: 1 })
  let width = 0, zoom = 1
  const pages = Array.from({ length: doc.numPages }, (_, i) => el('div', { class: 'sheetpage', role: 'group', 'aria-label': `Page ${i + 1}` }))
  box.append(...pages)
  $('stage').replaceChildren(box)

  const at = el('output', {}, `1 of ${doc.numPages}`)
  const setZoom = (z) => { const p = scrollY / document.body.scrollHeight; zoom = Math.min(4, Math.max(0.5, z)); size(); scrollTo(0, p * document.body.scrollHeight) }
  $('tools').replaceChildren(at, el('span', { class: 'gap' }), iconButton('minus', 'Smaller', () => setZoom(zoom / 1.25)), iconButton('plus', 'Larger', () => setZoom(zoom * 1.25)))
  $('tools').hidden = false
  $('fact').textContent = `${doc.numPages} page${doc.numPages === 1 ? '' : 's'}`

  const drawn = new Map()
  async function draw(node) {
    const n = pages.indexOf(node)
    if (drawn.get(n) === width) return
    drawn.set(n, width)
    const page = await doc.getPage(n + 1)
    const plain = page.getViewport({ scale: 1 })
    const viewport = page.getViewport({ scale: width / plain.width })
    const sharp = Math.min(2, devicePixelRatio || 1, Math.sqrt(16e6 / (viewport.width * viewport.height)))
    const canvas = el('canvas', { width: Math.round(viewport.width * sharp), height: Math.round(viewport.height * sharp) })
    node.style.height = `${viewport.height}px`
    await page.render({ canvas, canvasContext: canvas.getContext('2d'), viewport, transform: sharp === 1 ? null : [sharp, 0, 0, sharp, 0, 0] }).promise
    if (drawn.get(n) !== width) return
    const layer = el('div', { class: 'textLayer' })
    layer.style.setProperty('--total-scale-factor', String(viewport.scale))
    node.replaceChildren(canvas, layer)
    await new pdfjs.TextLayer({ textContentSource: page.streamTextContent(), container: layer, viewport }).render()
    page.cleanup()
  }
  // Pages far away give their pixels back, so a long document stays small.
  const near = new IntersectionObserver((es) => {
    for (const e of es) {
      if (e.isIntersecting) draw(e.target).catch((err) => console.error(err))
      else if (e.target.childElementCount) { drawn.delete(pages.indexOf(e.target)); e.target.replaceChildren() }
    }
  }, { rootMargin: '1500px 0px' })
  const reading = new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) at.textContent = `${pages.indexOf(e.target) + 1} of ${doc.numPages}`
  }, { rootMargin: '-45% 0px -45% 0px' })

  function size() {
    const next = Math.round(Math.min(920, box.clientWidth - 24) * zoom)
    if (next === width || next <= 0) return
    width = next
    for (const p of pages) { p.style.width = `${width}px`; if (!drawn.has(pages.indexOf(p))) p.style.height = `${width * base.height / base.width}px` }
    near.disconnect()
    for (const p of pages) near.observe(p)
  }
  size()
  for (const p of pages) reading.observe(p)
  let timer
  new ResizeObserver(() => { clearTimeout(timer); timer = setTimeout(size, 120) }).observe(box)
}
