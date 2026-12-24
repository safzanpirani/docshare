import { button, el } from '../ui.js'

const CHUNK = 200

// Ids above 2^53 change when parsed as numbers; keep their digits.
class Exact { constructor(source) { this.source = source } }

export function parseJson(text) {
  text = text.replace(/^\uFEFF/, '')
  if (!/\d{16}/.test(text)) return JSON.parse(text)
  return JSON.parse(text, (_, v, ctx) => (typeof v === 'number' && ctx?.source && /^-?\d{16,}$/.test(ctx.source) && String(v) !== ctx.source ? new Exact(ctx.source) : v))
}

export function json(text) {
  const root = el('div', { class: 'tree' })
  const value = parseJson(text)
  root.append(node(undefined, value, 0))
  const all = (open) => () => {
    let budget = 5000
    const walk = (at) => { for (const d of at.querySelectorAll(':scope > details, :scope > div > details')) { if (open && --budget < 0) return; d.open = open; if (open) { d.fill?.(); walk(d) } } }
    if (open) walk(root)
    else for (const d of root.querySelectorAll('details details')) d.open = false
  }
  return { node: root, tools: value && typeof value === 'object' ? [button('Expand all', all(true)), button('Collapse all', all(false))] : [] }
}

function scalar(v) {
  if (v instanceof Exact) return el('span', { class: 'n' }, v.source)
  if (typeof v === 'string') return el('span', { class: 's' }, JSON.stringify(v))
  return el('span', { class: typeof v === 'number' ? 'n' : 'k' }, String(v))
}

function preview(v, isArray) {
  const n = isArray ? v.length : Object.keys(v).length
  if (!n) return isArray ? '[]' : '{}'
  if (isArray) return `[${n.toLocaleString()} item${n === 1 ? '' : 's'}]`
  const keys = Object.keys(v)
  return `{ ${keys.slice(0, 5).join(', ')}${n > 5 ? ', …' : ''} }`
}

function node(key, v, depth) {
  const label = key === undefined ? [] : [el('b', {}, typeof key === 'number' ? String(key) : key), ': ']
  if (v === null || typeof v !== 'object' || v instanceof Exact) return el('div', {}, label, scalar(v))
  const isArray = Array.isArray(v)
  const keys = isArray ? v.length : Object.keys(v)
  const count = isArray ? v.length : keys.length
  if (!count) return el('div', {}, label, el('em', {}, isArray ? '[]' : '{}'))
  const box = el('details', {}, el('summary', {}, label, el('em', {}, preview(v, isArray))))
  let done = 0
  const more = () => {
    const until = Math.min(count, done + CHUNK)
    const add = []
    for (; done < until; done++) { const k = isArray ? done : keys[done]; add.push(node(k, v[k], depth + 1)) }
    box.append(...add)
    if (done < count) {
      const b = el('button', { type: 'button', onclick: () => { row.remove(); more() } }, `Show ${Math.min(CHUNK, count - done)} more of ${(count - done).toLocaleString()}`)
      const row = el('div', {}, b)
      box.append(row)
    }
  }
  box.fill = () => { if (!done) more() }
  box.addEventListener('toggle', () => { if (box.open) box.fill() })
  if (depth === 0 || (depth === 1 && count <= 12)) { box.open = true; box.fill() }
  return box
}
