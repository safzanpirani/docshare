import { el } from '../ui.js'

const PAGE = 200

export function parseTable(text, sep) {
  const rows = []
  let row = [], field = '', quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c !== '"') field += c
      else if (text[i + 1] === '"') { field += '"'; i++ }
      else quoted = false
    } else if (c === '"' && field === '') quoted = true
    else if (c === sep) { row.push(field); field = '' }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++
      row.push(field); field = ''
      if (row.length > 1 || row[0] !== '') rows.push(row)
      row = []
    } else field += c
  }
  row.push(field)
  if (row.length > 1 || row[0] !== '') rows.push(row)
  return rows
}

// Excel in much of Europe writes semicolons into .csv files.
export function separatorOf(text, ext) {
  if (ext === 'tsv') return '\t'
  const line = text.slice(0, 4000).split('\n')[0]
  const count = (s) => line.split(s).length
  return [',', ';', '\t', '|'].reduce((best, s) => (count(s) > count(best) ? s : best))
}

const number = (s) => { const n = Number(s.replace(/^[$€£₹]\s?|,(?=\d{3}\b)|\s?%$/g, '')); return s.trim() === '' || Number.isNaN(n) ? undefined : n }

export function table(text, cfg) {
  text = text.replace(/^\uFEFF/, '')
  const [head = [], ...body] = parseTable(text, separatorOf(text, cfg.ext))
  const width = Math.max(head.length, ...body.slice(0, 1000).map((r) => r.length))
  const numeric = Array.from({ length: width }, (_, c) => {
    const some = body.slice(0, 200).map((r) => r[c] ?? '').filter((v) => v.trim() !== '')
    return some.length > 0 && some.every((v) => number(v) !== undefined)
  })
  let rows = body.map((r, i) => ({ r, i })), order = rows, sort = [-1, 1], query = ''
  const tbl = el('table')
  const ths = Array.from({ length: width }, (_, c) => el('th', { class: numeric[c] && 'num', scope: 'col', title: head[c] || '', onclick: () => {
    sort = sort[0] === c ? (sort[1] === 1 ? [c, -1] : [-1, 1]) : [c, 1]
    arrange()
  } }, head[c] ?? ''))
  tbl.append(el('thead', {}, el('tr', {}, el('th', {}, '#'), ths)))
  const count = el('output')
  const near = new IntersectionObserver((es) => { for (const e of es) if (e.isIntersecting) { near.unobserve(e.target); fill(e.target) } }, { rootMargin: '1500px 0px' })
  const fill = (tb) => tb.replaceChildren(...order.slice(tb.from, tb.from + PAGE).map(({ r, i }) => el('tr', {}, el('td', {}, String(i + 1)),
    Array.from({ length: width }, (_, c) => el('td', { class: numeric[c] && 'num', title: (r[c] ?? '').length > 40 ? r[c] : null }, r[c] ?? '')))))

  function arrange() {
    const [c, d] = sort
    ths.forEach((th, i) => i === c ? th.setAttribute('aria-sort', d === 1 ? 'ascending' : 'descending') : th.removeAttribute('aria-sort'))
    order = query ? rows.filter(({ r }) => r.some((v) => v.toLowerCase().includes(query))) : rows
    if (c >= 0) {
      const key = numeric[c] ? (x) => number(x.r[c] ?? '') ?? -Infinity : (x) => x.r[c] ?? ''
      const cmp = numeric[c] ? (a, b) => a - b : new Intl.Collator(undefined, { numeric: true }).compare
      order = [...order].sort((a, b) => cmp(key(a), key(b)) * d)
    }
    for (const tb of [...tbl.tBodies]) tb.remove()
    near.disconnect()
    for (let from = 0; from < order.length; from += PAGE) {
      const tb = el('tbody')
      tb.from = from
      tbl.append(tb)
      if (from === 0) fill(tb)
      else { const td = el('td', { colSpan: width + 1 }); td.style.height = `${Math.min(PAGE, order.length - from) * 33}px`; tb.append(el('tr', {}, td)); near.observe(tb) }
    }
    count.textContent = query ? `${order.length.toLocaleString()} of ${rows.length.toLocaleString()} rows` : `${rows.length.toLocaleString()} rows`
  }
  arrange()
  const box = el('div', { class: 'sheet' }, tbl)
  return {
    node: box, tools: [count],
    find: { search: (q) => { query = q.toLowerCase(); arrange(); box.scrollTop = 0; return -1 }, show() {}, large: true },
    // Column widths come from the first rows and then hold still while more rows load.
    shown: () => { if (tbl.classList.contains('fixed') || order.length <= PAGE) return
      const cells = [...tbl.tHead.rows[0].cells], w = cells.map((c, i) => (i ? Math.ceil(c.getBoundingClientRect().width) + 16 : String(rows.length).length * 9 + 34))
      cells.forEach((c, i) => { c.style.width = `${w[i]}px` })
      tbl.style.width = `${w.reduce((a, b) => a + b, 0)}px`
      tbl.classList.add('fixed') },
  }
}
