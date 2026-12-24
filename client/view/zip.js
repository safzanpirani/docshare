// A zip keeps its table of contents at the end, so listing an archive of any
// size takes one or two small range requests. One file can be taken out alone.
import { fmtBytes, isTextKind, kindOf } from '../../src/kind.ts'
import { $, button, el, icon, openDialog, toast } from '../ui.js'
import { download } from './media.js'

const TAIL = 128 * 1024

async function part(cfg, from, to) {
  const res = await fetch(`${cfg.path}?raw=1`, { headers: { range: `bytes=${from}-${to - 1}` } })
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

export function endOfDirectory(tail, tailStart) {
  const v = new DataView(tail.buffer, tail.byteOffset, tail.byteLength)
  for (let i = tail.length - 22; i >= 0; i--) {
    if (v.getUint32(i, true) !== 0x06054b50) continue
    let count = v.getUint16(i + 10, true), size = v.getUint32(i + 12, true), offset = v.getUint32(i + 16, true)
    // zip64: the 32-bit fields are full and the real ones sit just before.
    const loc = i - 20
    if ((offset === 0xffffffff || count === 0xffff) && loc >= 0 && v.getUint32(loc, true) === 0x07064b50) {
      const at = Number(v.getBigUint64(loc + 8, true)) - tailStart
      if (at < 0) return undefined
      count = Number(v.getBigUint64(at + 32, true)); size = Number(v.getBigUint64(at + 40, true)); offset = Number(v.getBigUint64(at + 48, true))
    }
    return { count, size, offset }
  }
}

export function readDirectory(bytes) {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const utf8 = new TextDecoder()
  const files = []
  for (let i = 0; i + 46 <= bytes.length && v.getUint32(i, true) === 0x02014b50;) {
    const n = v.getUint16(i + 28, true), x = v.getUint16(i + 30, true), c = v.getUint16(i + 32, true)
    const f = {
      name: utf8.decode(bytes.subarray(i + 46, i + 46 + n)), flags: v.getUint16(i + 8, true), method: v.getUint16(i + 10, true),
      packed: v.getUint32(i + 20, true), size: v.getUint32(i + 24, true), offset: v.getUint32(i + 42, true),
    }
    for (let e = i + 46 + n; e + 4 <= i + 46 + n + x;) {
      const id = v.getUint16(e, true), len = v.getUint16(e + 2, true)
      if (id === 1) {
        let at = e + 4
        for (const key of ['size', 'packed', 'offset']) if (f[key] === 0xffffffff) { f[key] = Number(v.getBigUint64(at, true)); at += 8 }
      }
      e += 4 + len
    }
    if (!f.name.endsWith('/')) files.push(f)
    i += 46 + n + x + c
  }
  return files
}

async function extract(cfg, f) {
  if (f.flags & 1) throw new Error('This file is locked with a password.')
  if (f.method !== 0 && f.method !== 8) throw new Error('This file uses a compression the browser cannot open.')
  const head = await part(cfg, f.offset, f.offset + 30)
  const v = new DataView(head.buffer)
  const start = f.offset + 30 + v.getUint16(26, true) + v.getUint16(28, true)
  const bytes = f.packed ? await part(cfg, start, start + f.packed) : new Uint8Array()
  const blob = new Blob([bytes])
  return f.method === 0 ? blob : new Response(blob.stream().pipeThrough(new DecompressionStream('deflate-raw'))).blob()
}

export async function zip(cfg) {
  const from = Math.max(0, cfg.size - TAIL)
  const tail = await part(cfg, from, cfg.size)
  const end = endOfDirectory(tail, from)
  if (!end) throw new Error('not a zip')
  const dir = end.offset >= from ? tail.subarray(end.offset - from, end.offset - from + end.size) : await part(cfg, end.offset, end.offset + end.size)
  const files = readDirectory(dir).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))
  $('fact').textContent = `${files.length.toLocaleString()} file${files.length === 1 ? '' : 's'}`

  // Everything under one top folder: say the folder once, not on every row.
  const top = files.length > 1 && /^[^/]+\//.exec(files[0].name)?.[0]
  const shared = top && files.every((f) => f.name.startsWith(top)) ? top : ''
  const list = el('ul', { class: 'files' })
  const row = (f) => {
    const name = f.name.slice(shared.length), at = name.lastIndexOf('/') + 1
    return el('li', {}, el('button', { type: 'button', onclick: () => open(cfg, f) }, el('b', {}, at > 0 && el('em', {}, name.slice(0, at)), name.slice(at)), el('span', {}, fmtBytes(f.size))))
  }
  const input = el('input', { type: 'search', placeholder: 'Find a file', 'aria-label': 'Find a file', autocomplete: 'off' })
  const out = el('output')
  let shown = files
  const paint = (n = 500) => {
    list.replaceChildren(...shown.slice(0, n).map(row))
    if (shown.length > n) list.append(el('li', {}, el('button', { type: 'button', onclick: () => paint(n + 2000) }, el('b', {}, `Show ${Math.min(2000, shown.length - n).toLocaleString()} more`))))
  }
  input.addEventListener('input', () => {
    const q = input.value.toLowerCase()
    shown = files.filter((f) => f.name.toLowerCase().includes(q))
    out.textContent = q ? (shown.length ? shown.length.toLocaleString() : 'None') : ''
    paint()
  })
  $('tools').replaceChildren(el('div', { class: 'find', role: 'search' }, input, out), el('output', {}, shared && `in ${shared}`), el('span', { class: 'gap' }),
    el('output', {}, `${fmtBytes(files.reduce((n, f) => n + f.size, 0))} unpacked`))
  $('tools').hidden = false
  paint()
  $('stage').replaceChildren(files.length ? list : el('p', { class: 'wait' }, 'This archive has no files in it.'))
}

async function open(cfg, f) {
  const name = f.name.split('/').pop()
  const kind = kindOf(name, '')
  try {
    if (f.size > 300e6) return toast('This file is too large to take out here. Download the archive.')
    if (f.size > 5e6) toast('Opening…')
    const blob = await extract(cfg, f)
    const save = () => download(blob, name)
    let body
    if (kind === 'image' && f.size < 40e6) {
      body = el('img', { alt: name, src: URL.createObjectURL(name.endsWith('.svg') ? blob.slice(0, blob.size, 'image/svg+xml') : blob) })
    } else if ((isTextKind(kind) || f.size < 100_000) && f.size < 5e6) {
      const text = await blob.text()
      if (!text.slice(0, 8192).includes('\0')) {
        const { Lines } = await import('./lines.js')
        const lines = new Lines(text, { ...cfg, name, ext: name.includes('.') ? name.split('.').pop().toLowerCase() : name.toLowerCase() }, undefined, { hash: false })
        await lines.ready
        body = lines.root
      }
    }
    if (!body) return save()
    const d = openDialog('peek', el('div', { class: 'top' }, el('span', {}, name), button('Download', save),
      el('button', { type: 'button', class: 'btn icon', 'aria-label': 'Close', onclick: () => d.close() }, icon('close'))), body)
  } catch (e) {
    console.error(e)
    toast(e.message.endsWith('.') ? e.message : 'This file could not be opened.')
  }
}
