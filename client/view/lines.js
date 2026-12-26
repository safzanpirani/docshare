// Numbered lines of any length of text. Lines live in blocks of 200 that are
// filled as they come near the screen, so a million lines open as fast as ten.
import { $, el, iconButton, button, copyText } from '../ui.js'
import { ansiLines, hasAnsi, stripAnsi } from './ansi.js'

const BLOCK = 200
const KEEP_ALL = 20_000 // up to here every line is in the page, so the browser's own search works
const LONG = 20_000 // characters shown of one line
const HIGHLIGHT_MAX = 400_000
const esc = (s) => s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'))
const LEVEL = /\b(ERROR|ERR|FATAL|CRITICAL|PANIC|Traceback|Exception)\b|\b(WARN|WARNING)\b/

function split(text) {
  const lines = text.split('\n')
  if (lines.length > 1 && lines.at(-1) === '') lines.pop()
  // A progress bar rewrites its line with \r; show what stood there last.
  return lines.map((l) => {
    if (l.endsWith('\r')) l = l.slice(0, -1)
    const at = l.lastIndexOf('\r')
    return at < 0 ? l : l.slice(at + 1)
  })
}

export class Lines {
  constructor(text, cfg, end, { hash = true } = {}) {
    this.cfg = cfg
    this.hash = hash
    this.raw = split(text)
    this.breakAt = this.raw.length
    this.end = end
    this.loaded = text
    if (end) for (const line of split(end.text)) this.raw.push(line)
    this.ansi = hasAnsi(text) || (end && hasAnsi(end.text))
    this.plain = this.ansi ? this.raw.map(stripAnsi) : this.raw
    this.levels = !this.ansi && /^(log|out|err)$/.test(cfg.ext)
    this.rows = null // indexes into raw while filtered
    this.root = el('div', { class: 'lines', tabIndex: -1 })
    this.root.classList.toggle('wrap', this.wrapped = this.startWrapped())
    this.root.addEventListener('click', (e) => this.pick(e))
    this.near = new IntersectionObserver((es) => { for (const e of es) e.isIntersecting ? this.fill(e.target) : this.seen.delete(e.target); this.paint() }, { rootMargin: '900px 0px' })
    this.seen = new Set()
    this.ready = this.highlight(text).then(() => { this.layout(); if (hash) this.fromHash() })
    if (hash) addEventListener('hashchange', () => this.fromHash())
  }

  startWrapped() {
    // Prose wraps. Code and logs keep their columns where there is room.
    return innerWidth < 720 || /^(txt|text|md|markdown|mdx)$/.test(this.cfg.ext) || this.raw.length < 50 && this.raw.some((l) => l.length > 400)
  }

  async highlight(text) {
    if (this.ansi) { this.html = ansiLines(this.raw); return }
    if (this.levels || text.length > HIGHLIGHT_MAX || this.raw.some((l) => l.length > LONG)) return
    const { highlightLines } = await import('./highlight.js')
    this.html = highlightLines(this.raw.join('\n'), this.cfg.ext, this.cfg.name)
  }

  line(i) {
    const raw = this.raw[i]
    if (raw.length > LONG) return `${esc(this.plain[i].slice(0, LONG))}<span class="cut"> … ${(raw.length - LONG).toLocaleString()} more characters</span>`
    if (this.html) return this.html[i] ?? ''
    const m = this.levels && LEVEL.exec(raw.slice(0, 200))
    return m ? `<span class="${m[1] ? 'err' : 'warn'}">${esc(raw)}</span>` : esc(raw)
  }

  // Lines after a gap have no known number.
  number(i) { return this.end && i >= this.breakAt ? '' : i + 1 }

  layout() {
    this.near.disconnect()
    this.seen.clear()
    const count = this.rows ? this.rows.length : this.raw.length
    this.root.style.setProperty('--digits', String(Math.max(3, String(this.raw.length).length)))
    const blocks = []
    const gapAt = this.end && !this.rows ? this.breakAt : -1
    for (let from = 0; from < count;) {
      if (from === gapAt) blocks.push(this.gap())
      const to = Math.min(count, from + BLOCK, from < gapAt ? gapAt : Infinity)
      const b = el('div', { class: 'block' })
      b.from = from
      b.to = to
      b.style.height = `${(to - from) * 20}px`
      blocks.push(b)
      from = to
    }
    if (!count) blocks.push(el('p', { class: 'note' }, this.rows ? 'No line contains this.' : 'This file is empty.'))
    this.blocks = blocks.filter((b) => b.from !== undefined)
    this.root.replaceChildren(...blocks)
    for (const b of this.blocks) this.near.observe(b)
    if (count <= KEEP_ALL) {
      const rest = [...this.blocks]
      const step = () => {
        const until = performance.now() + 8
        while (rest.length && performance.now() < until) this.fill(rest.shift(), true)
        if (rest.length) setTimeout(step, 16)
      }
      step()
    }
  }

  fill(b, quiet) {
    if (!quiet) this.seen.add(b)
    if (b.filled) return
    b.filled = true
    let html = ''
    for (let r = b.from; r < b.to; r++) {
      const i = this.rows ? this.rows[r] : r
      html += `<div class="l" data-i="${i}" data-n="${this.number(i)}">${this.line(i)}</div>`
    }
    b.innerHTML = html // every part is escaped by line()
    b.style.height = ''
    b.style.containIntrinsicSize = `auto ${(b.to - b.from) * 20}px`
    this.marked(b)
  }

  node(i) {
    const r = this.rows ? this.rows.indexOf(i) : i
    const b = this.blocks.find((x) => r >= x.from && r < x.to)
    if (!b) return
    this.fill(b)
    return b.children[r - b.from]
  }

  go(i, block = 'center') { this.node(i)?.scrollIntoView({ block }) }

  // ---- links to lines
  pick(e) {
    const l = e.target.closest('.l')
    // Only the number column selects; the text stays free for selecting words.
    if (!this.hash || !l || !l.dataset.n || e.clientX > l.getBoundingClientRect().left + parseFloat(getComputedStyle(l).paddingLeft)) return
    const n = Number(l.dataset.n)
    const range = e.shiftKey && this.picked ? [Math.min(this.picked[0], n), Math.max(this.picked[0], n)] : [n, n]
    const same = this.picked && this.picked[0] === n && this.picked[1] === n
    history.replaceState(null, '', same ? location.pathname + location.search : `#L${range[0]}${range[1] > range[0] ? `-L${range[1]}` : ''}`)
    this.select(same ? null : range)
  }
  fromHash() {
    const m = /^#L(\d+)(?:-L?(\d+))?$/.exec(location.hash)
    if (!m) return this.select(null)
    const a = Math.min(this.raw.length, +m[1]) || 1, b = Math.min(this.raw.length, +(m[2] || m[1]))
    this.select([a, Math.max(a, b)])
    requestAnimationFrame(() => this.go(a - 1))
  }
  select(range) {
    this.picked = range
    for (const l of this.root.querySelectorAll('.picked')) l.classList.remove('picked')
    for (const b of this.blocks || []) if (b.filled) this.marked(b)
  }
  marked(b) {
    if (this.picked) for (const l of b.children) if (+l.dataset.n >= this.picked[0] && +l.dataset.n <= this.picked[1]) l.classList.add('picked')
  }

  // ---- search
  search(q) {
    this.query = q.toLowerCase()
    this.hits = []
    if (this.query) {
      for (let i = 0; i < this.plain.length && this.hits.length < 50_000; i++) {
        const low = this.plain[i].toLowerCase()
        for (let at = low.indexOf(this.query); at >= 0 && this.hits.length < 50_000; at = low.indexOf(this.query, at + this.query.length)) this.hits.push([i, at])
      }
    }
    if (this.rows) { this.rows = this.only(); this.layout() }
    this.paint()
    return this.hits.length
  }
  only() { return this.query ? [...new Set(this.hits.map((h) => h[0]))] : null }
  show(n) {
    this.now = this.hits[n]
    if (this.now) this.go(this.now[0])
    this.paint()
  }
  // Colour the matches on screen without touching the text (CSS highlights).
  paint() {
    if (!window.Highlight || !CSS.highlights) return
    const all = [], now = []
    if (this.query) for (const b of this.seen) for (const l of b.children) {
      const i = +l.dataset.i
      const low = this.plain[i].toLowerCase()
      let at = low.indexOf(this.query)
      if (at < 0) continue
      const parts = []
      const walk = document.createTreeWalker(l, NodeFilter.SHOW_TEXT)
      for (let n, pos = 0; (n = walk.nextNode()); pos += n.length) parts.push([n, pos])
      const point = (p) => { const hit = parts.findLast(([, pos]) => pos <= p); return hit && [hit[0], Math.min(hit[0].length, p - hit[1])] }
      for (; at >= 0; at = low.indexOf(this.query, at + this.query.length)) {
        const a = point(at), z = point(at + this.query.length - 0.5)
        if (!a || !z) continue
        const r = new Range()
        r.setStart(a[0], a[1]); r.setEnd(z[0], Math.ceil(z[1]));
        (this.now && this.now[0] === i && this.now[1] === at ? now : all).push(r)
      }
    }
    CSS.highlights.set('find', new Highlight(...all))
    CSS.highlights.set('now', new Highlight(...now))
  }

  // ---- the middle of a very large file
  gap() {
    const from = this.next ?? 4 * 1024 * 1024
    // The same bar until this part is here: a new one could load it a second time.
    if (this.barFrom === from) return this.bar
    const missing = this.end.from - from
    const say = `${(missing / 1024 / 1024).toFixed(missing < 1e7 ? 1 : 0)} MB not loaded`
    const status = el('span', { role: 'status' }, say)
    const more = button('Load 8 MB more', async () => {
      more.disabled = true
      status.textContent = say
      const to = Math.min(this.end.from, from + 8 * 1024 * 1024)
      let ended = false
      try {
        const res = await fetch(`${this.cfg.path}?raw=1`, { headers: { range: `bytes=${from}-${to - 1}` } })
        ended = res.status === 404 || res.status === 410
        const bytes = res.status === 206 ? new Uint8Array(await res.arrayBuffer()) : undefined
        if (bytes?.length !== to - from) throw new Error(`HTTP ${res.status}, ${bytes?.length ?? 'no'} bytes`)
        this.append(bytes, to)
      } catch (e) {
        console.error(e)
        status.textContent = `${say}. ${ended ? 'This link has ended.' : 'Loading failed, try again.'}`
        more.disabled = false
      }
    })
    this.barFrom = from
    this.bar = el('div', { class: 'skipped' }, status, more, button('Go to the end', () => scrollTo(0, document.body.scrollHeight)))
    return this.bar
  }
  append(bytes, to) {
    // Parts are cut anywhere, so join the last half line with this part.
    const decoder = this.decoder ??= new TextDecoder()
    const text = (this.carry ?? '') + decoder.decode(bytes, { stream: true })
    const done = to >= this.end.from
    const cut = done ? text.length : text.lastIndexOf('\n') + 1
    this.carry = text.slice(cut)
    const add = split(text.slice(0, cut))
    const tail = this.raw.splice(this.breakAt), ptail = this.plain === this.raw ? null : this.plain.splice(this.breakAt)
    for (const l of add) this.raw.push(l)
    for (const l of tail) this.raw.push(l)
    if (ptail) { for (const l of add) this.plain.push(stripAnsi(l)); for (const l of ptail) this.plain.push(l); this.html = ansiLines(this.raw) }
    this.breakAt += add.length
    this.next = to
    if (done) this.end = null
    const y = scrollY
    this.layout()
    scrollTo(0, y)
  }

  tools() {
    const wrap = button('Wrap', () => {
      this.wrapped = !this.wrapped
      wrap.setAttribute('aria-pressed', this.wrapped)
      this.root.classList.toggle('wrap', this.wrapped)
    }, { 'aria-pressed': String(this.wrapped) })
    const filter = button('Only matches', () => {
      this.rows = this.rows ? null : this.only()
      filter.setAttribute('aria-pressed', !!this.rows)
      this.layout()
      if (!this.rows && this.now) this.go(this.now[0])
    }, { 'aria-pressed': 'false' })
    this.filterButton = filter
    filter.hidden = true
    return [filter, wrap]
  }
  searched(q) {
    if (!this.filterButton) return
    this.filterButton.hidden = !q
    if (!q && this.rows) { this.rows = null; this.filterButton.setAttribute('aria-pressed', 'false'); this.layout() }
  }
  get large() { return this.raw.length > KEEP_ALL }
}

// The search field. It drives whichever view is on screen through
// search(query) → count and show(n).
export function finder(slot) {
  let target, count = 0, at = -1, timer, rowsOnly = false
  const input = el('input', { type: 'search', placeholder: 'Find', 'aria-label': 'Find in this file', autocomplete: 'off', spellcheck: false, enterKeyHint: 'search' })
  const out = el('output')
  const step = (d) => { if (count) { at = (at + d + count) % count; target.show(at); label() } }
  const up = iconButton('up', 'Previous match', () => step(-1)), down = iconButton('down', 'Next match', () => step(1))
  up.className = down.className = ''
  const label = () => {
    out.textContent = !input.value || rowsOnly ? '' : count ? `${(at + 1).toLocaleString()} of ${count.toLocaleString()}` : 'None'
    up.hidden = down.hidden = !count
  }
  const run = (jump = true) => {
    count = target.search(input.value.trim() ? input.value : '')
    rowsOnly = count < 0 // a table filters its rows and counts them itself
    if (rowsOnly) count = 0
    target.searched?.(input.value)
    at = count ? 0 : -1
    if (count && jump) target.show(0)
    label()
  }
  input.addEventListener('input', () => { clearTimeout(timer); timer = setTimeout(run, 120) })
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); clearTimeout(timer); if (at < 0) run(); else step(e.shiftKey ? -1 : 1) }
    if (e.key === 'Escape') { input.value = ''; run(); input.blur() }
  })
  addEventListener('keydown', (e) => {
    if (slot.hidden || !target) return
    // The browser's own search cannot see lines that are not in the page yet.
    if ((e.metaKey || e.ctrlKey) && e.key === 'f' && target.large) { e.preventDefault(); input.select(); input.focus() }
    if (e.key === '/' && !e.metaKey && !e.ctrlKey && !/^(INPUT|TEXTAREA|SELECT)$/.test(document.activeElement?.tagName)) { e.preventDefault(); input.focus() }
  })
  slot.replaceChildren(input, out, up, down)
  label()
  return { use(t) { if (target !== t) { target = t; if (input.value) run(false); else label() } } }
}
