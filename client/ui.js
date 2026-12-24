// Small DOM helpers shared by the file page and the upload page.
export const $ = (id) => document.getElementById(id)

export function el(tag, props, ...children) {
  const node = document.createElement(tag)
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue
    if (k === 'class') node.className = v
    else if (k.startsWith('on')) node.addEventListener(k.slice(2), v)
    else if (k in node && k !== 'list') node[k] = v
    else node.setAttribute(k, v === true ? '' : v)
  }
  node.append(...children.flat().filter((c) => c !== undefined && c !== null && c !== false))
  return node
}

const PATHS = {
  up: 'M5 12l5-5 5 5', down: 'M5 8l5 5 5-5', prev: 'M12.5 5 7 10l5.5 5M5.5 5v10', next: 'M7.5 5 13 10l-5.5 5M14.5 5v10',
  plus: 'M10 4.5v11M4.5 10h11', minus: 'M4.5 10h11', close: 'M5.5 5.5l9 9M14.5 5.5l-9 9',
  copy: 'M9 7h5.5a2 2 0 0 1 2 2v5.5a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V9a2 2 0 0 1 2-2M13 7V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v6.5A1.5 1.5 0 0 0 5 13h2',
  trash: 'M4 6h12M8 6V4h4v2M5.5 6l.7 10h7.6l.7-10', qr: 'M3.5 3.5h5v5h-5zM11.5 3.5h5v5h-5zM3.5 11.5h5v5h-5zM11.5 11.5h2v2h-2zM16.5 11.5v5h-5M14.5 14.5h.01',
  retry: 'M15.5 7A6 6 0 1 0 16 11M15.8 3.5V7h-3.5', check: 'M4.5 10.5 8.5 14.5l7-9',
}
export function icon(name) {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', '0 0 20 20')
  svg.setAttribute('aria-hidden', 'true')
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', PATHS[name])
  svg.append(path)
  return svg
}

export const button = (label, onclick, props = {}) => el('button', { type: 'button', class: 'btn', onclick, ...props }, label)
export const iconButton = (name, label, onclick, props = {}) =>
  el('button', { type: 'button', class: 'btn icon', 'aria-label': label, title: label, onclick, ...props }, icon(name))

// A row of choices with one thumb that slides to the picked one.
export function segmented(label, options, value, onpick) {
  const thumb = el('i')
  const buttons = options.map(([key, text]) => el('button', {
    type: 'button', 'aria-pressed': String(key === value), onclick: () => { if (key !== value) { set(key); onpick(key) } },
  }, text))
  const root = el('div', { class: 'seg', role: 'group', 'aria-label': label }, thumb, ...buttons)
  const place = () => {
    const b = buttons[options.findIndex(([key]) => key === value)]
    if (!b) { thumb.style.width = '0'; return }
    thumb.style.width = `${b.offsetWidth}px`
    thumb.style.transform = `translateX(${b.offsetLeft}px)`
  }
  function set(key) {
    value = key
    buttons.forEach((b, i) => b.setAttribute('aria-pressed', String(options[i][0] === key)))
    place()
  }
  new ResizeObserver(place).observe(root)
  root.set = set
  return root
}

let toastTimer
export function toast(message) {
  let t = $('toast')
  if (!t) { t = el('div', { id: 'toast', role: 'status' }); document.body.append(t); t.offsetWidth }
  t.textContent = message
  t.classList.add('on')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => t.classList.remove('on'), 1800)
}

export async function copyText(text, message = 'Copied') {
  try {
    await navigator.clipboard.writeText(text)
  } catch {
    // Older browsers, and pages without clipboard permission.
    const area = el('textarea', { value: text, readOnly: true, class: 'offscreen' })
    area.style.position = 'fixed'
    area.style.opacity = '0'
    document.body.append(area)
    area.select()
    const ok = document.execCommand('copy')
    area.remove()
    if (!ok) { toast('Copying is blocked in this browser'); return false }
  }
  toast(message)
  return true
}

export function openDialog(className, ...children) {
  const d = el('dialog', { class: className, onclose: () => d.remove(), onclick: (e) => { if (e.target === d) d.close() } }, ...children)
  document.body.append(d)
  d.showModal()
  return d
}

export async function showQr(url) {
  const { encode } = await import('uqr')
  const { data, size } = encode(url, { border: 0, ecc: 'M' })
  let path = ''
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (data[y][x]) path += `M${x} ${y}h1v1h-1z`
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`)
  svg.setAttribute('role', 'img')
  svg.setAttribute('aria-label', 'QR code')
  svg.setAttribute('shape-rendering', 'crispEdges')
  const p = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  p.setAttribute('d', path)
  svg.append(p)
  const d = openDialog('', el('div', { class: 'qr' }, svg, el('p', {}, url), button('Close', () => d.close())))
}

export const clock = (seconds) => {
  if (!Number.isFinite(seconds)) return ''
  const s = Math.round(seconds)
  const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60
  return `${h ? `${h}:${String(m).padStart(2, '0')}` : m}:${String(s % 60).padStart(2, '0')}`
}
