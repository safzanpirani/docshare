// Everything made of text: code, logs, Markdown, tables, JSON, diffs, HTML.
import { decodeStart, textEncodingOf } from '../../src/textbytes.ts'
import { $, button, copyText, el, segmented } from '../ui.js'
import { Lines, finder } from './lines.js'

const MB = 1024 * 1024
const WHOLE_MAX = 24 * MB // larger files show their start and end
const HEAD = 4 * MB, TAIL = 1 * MB

const RICH = {
  markdown: ['Rendered', (t, cfg) => import('./markdown.js').then((m) => m.markdown(t, cfg))],
  csv: ['Table', (t, cfg) => import('./table.js').then((m) => m.table(t, cfg))],
  json: ['Tree', (t, cfg) => import('./json.js').then((m) => m.json(t, cfg))],
  diff: ['Changes', (t, cfg) => import('./diff.js').then((m) => m.diff(t, cfg))],
}

async function fetchBytes(cfg, range) {
  const res = await fetch(`${cfg.path}?raw=1`, range ? { headers: { range } } : undefined)
  if (!res.ok) throw new Error(`HTTP ${res.status}`)
  return new Uint8Array(await res.arrayBuffer())
}

export async function text(cfg) {
  const source = $('source')
  const stage = $('stage')
  let start = source.textContent
  let end // last part of a file too large to load whole
  let complete = cfg.complete
  if (!complete) {
    if (cfg.size <= WHOLE_MAX) {
      const bytes = await fetchBytes(cfg)
      start = new TextDecoder(textEncodingOf(bytes) || 'utf-8').decode(bytes)
      complete = true
    } else {
      const [head, tail] = await Promise.all([
        fetchBytes(cfg, `bytes=0-${HEAD - 1}`), fetchBytes(cfg, `bytes=${cfg.size - TAIL}-${cfg.size - 1}`),
      ])
      start = decodeStart(head, false)
      const t = new TextDecoder().decode(tail)
      end = { text: t.slice(t.indexOf('\n') + 1), from: cfg.size - TAIL + new TextEncoder().encode(t.slice(0, t.indexOf('\n') + 1)).length }
    }
  }
  const plainText = (cfg.ext === 'txt' || cfg.ext === 'text')
  const looksMarkdown = plainText && start.length < MB && /^(#{1,4} \S|```|[-*] \*\*|\|.+\|$)/m.test(start)
  let rich = complete ? RICH[looksMarkdown ? 'markdown' : cfg.kind] : undefined
  if (cfg.kind === 'html') rich = ['Page', async () => $('preview')]
  // A tree of a huge file would take longer to build than to read.
  if (cfg.kind === 'json' && start.length > 12 * MB) rich = undefined

  const views = {}
  const tools = $('tools')
  const slot = el('div', { class: 'find', role: 'search' })
  const extras = el('div', { class: 'extras' })
  extras.style.display = 'contents'
  let mode = rich ? 'rich' : 'source'

  async function build(which) {
    if (which === 'rich') {
      try { return wrap(await rich[1](start, cfg)) } catch (e) {
        console.error(e)
        if (cfg.kind === 'html') throw e
        rich = undefined // e.g. JSON that does not parse
        seg?.remove()
        mode = 'source'
        return build('source')
      }
    }
    const lines = new Lines(start, cfg, end)
    await lines.ready
    return { node: lines.root, find: lines, tools: lines.tools() }
  }
  const wrap = (v) => (v instanceof Node ? { node: v } : v)

  async function show(which) {
    mode = which
    const v = views[which] ??= await build(which)
    if (mode !== which && views[mode]) return
    if (cfg.kind === 'html') {
      $('preview').hidden = which === 'source'
      for (const n of [...stage.children]) if (n !== $('preview')) n.remove()
      if (which === 'source') stage.append(v.node)
    } else stage.replaceChildren(v.node)
    extras.replaceChildren(...(v.tools || []))
    slot.replaceWith(slot)
    slot.hidden = !v.find
    if (v.find) search.use(v.find)
    v.shown?.()
  }
  const search = finder(slot)
  const seg = rich && segmented('View', [['rich', rich[0]], ['source', 'Source']], mode, show)
  const copyAll = complete && cfg.size < 4 * MB && button('Copy text', () => copyText(start, 'Text copied'), { id: 'copy-text' })
  tools.replaceChildren(...[seg, slot, extras, el('span', { class: 'gap' }), copyAll].filter(Boolean))
  tools.hidden = false
  if (/^#L\d/.test(location.hash) && rich) { seg.set('source'); mode = 'source' }
  await show(mode)
  addEventListener('hashchange', () => {
    if (/^#L\d/.test(location.hash) && mode !== 'source') { seg?.set('source'); show('source') }
  })
}

// A file with an unknown name: if its first bytes are text, show the text.
const BINARY = /^(bin|exe|dll|dmg|iso|img|msi|pkg|deb|rpm|7z|rar|gz|tgz|xz|zst|bz2|tar|so|dylib|class|wasm|psd|ai|docx?|xlsx?|pptx?|sqlite|db|safetensors|gguf|pt|pth|onnx|ttf|otf|woff2?|blend|fbx)$/
export async function sniff(cfg) {
  if (BINARY.test(cfg.ext) || !cfg.size) return
  const bytes = await fetchBytes(cfg, 'bytes=0-4095')
  const t = textEncodingOf(bytes) && new TextDecoder().decode(bytes)
  if (!t || (t.match(/[\uFFFD\x00-\x08\x0e-\x1a\x1c-\x1f]/g) || []).length > t.length / 100) return
  $('stage').replaceChildren(el('pre', { id: 'source' }))
  await text({ ...cfg, kind: 'text', complete: false })
}
