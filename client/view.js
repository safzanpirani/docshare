// The page around one shared file (or several). The server already sent the bar,
// the facts and, where the browser can show it alone, the file; this adds the
// parts that need a script.
import { timeLeft } from '../src/kind.ts'
import { $, button, copyText, el, openDialog, showQr, toast } from './ui.js'

const cfg = JSON.parse($('cfg')?.textContent || '{}')

for (const t of document.querySelectorAll('time[data-local]')) {
  t.textContent = new Date(t.dateTime).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })
}

const left = $('left')
if (left && cfg.expiresAt) {
  left.title = `Until ${new Date(cfg.expiresAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`
  const tick = () => { left.textContent = timeLeft(cfg.expiresAt, Date.now()) }
  setInterval(tick, 30_000)
  document.addEventListener('visibilitychange', tick)
  tick()
}

// Copying while a line is selected copies the link to that line.
const shareUrl = () => cfg.url + (/^#L\d+(-L?\d+)?$/.test(location.hash) ? location.hash : '')
$('copy')?.addEventListener('click', () => copyText(shareUrl(), 'Link copied'))
$('qr')?.addEventListener('click', () => { $('more').open = false; showQr(shareUrl()) })

const more = $('more')
if (more) {
  document.addEventListener('click', (e) => { if (more.open && !more.contains(e.target)) more.open = false })
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && more.open) { more.open = false; more.querySelector('summary').focus() } })
  more.addEventListener('click', (e) => { if (e.target.closest('.items a')) more.open = false })
}

// Files this browser uploaded can be deleted from their own page.
function mine() {
  try { return JSON.parse(localStorage.getItem('docshare.recent') || '[]').some((x) => x.id === cfg.id) } catch { return false }
}
if (more && mine()) {
  let armed = false
  const del = el('button', { type: 'button', class: 'danger', onclick: async () => {
    if (!armed) { armed = true; del.textContent = cfg.files ? `Delete all ${cfg.files.length} files for everyone?` : 'Delete for everyone?'; return }
    const headers = { 'content-type': 'application/json' }
    const token = localStorage.getItem('docshare.ownertoken')
    if (token) headers['x-owner-token'] = token
    const res = await fetch('/api/delete', { method: 'POST', headers, body: JSON.stringify({ id: cfg.id }) }).catch(() => undefined)
    if (res?.ok || res?.status === 404) { location.href = '/'; return }
    const { stillOnline, error } = await res?.json().catch(() => undefined) ?? {}
    if (!stillOnline) { toast('Could not delete the file'); return }
    more.open = false
    const d = openDialog('peek', el('div', { class: 'top' }, el('span', {}, error === 'delete_incomplete' ? 'Still online. Delete again to finish.' : 'The link is gone. Still online:'), button('Close', () => d.close())),
      el('ul', { class: 'files' }, stillOnline.map((f) => el('li', {}, el('a', { href: f.url }, el('b', {}, f.filename), el('span', {}, f.reason))))))
  } }, 'Delete')
  more.querySelector('.items').append(del)
}

// Send a PDF or a table on to pulp, which opens it from its raw address. After the
// # it stays in the browser: whoever reads the address in a server log has the file.
const PULP = {
  pdf: [['organize', 'Organize pages'], ['compress', 'Compress'], ['edit-text', 'Edit text'], ['split', 'Split']],
  csv: [['csv-to-pdf', 'Convert to PDF']],
}
for (const [slug, label] of more ? PULP[cfg.kind] || [] : []) {
  more.querySelector('.items').append(el('a', {
    href: `https://pulp.subintern.com/${slug}#src=${encodeURIComponent(`${cfg.url}?raw=1`)}`, target: '_blank', rel: 'noopener',
  }, `${label} in pulp`))
}

// Pictures from the upload page can be read out (the server asks Gemini).
if (cfg.path?.startsWith('/i/')) {
  more.querySelector('.items').append(el('button', { type: 'button', onclick: async () => {
    more.open = false
    toast('Reading the text…')
    const res = await fetch(`/api/ocr/${cfg.id}`, { method: 'POST' }).catch(() => undefined)
    const data = await res?.json().catch(() => undefined)
    if (!res?.ok) return toast(res?.status === 503 ? 'Reading text is switched off here' : res?.status === 429 ? 'Too many at once. Try again in a minute.' : 'Could not read the text')
    if (!data.text.trim()) return toast('No text in this picture')
    const d = openDialog('peek', el('div', { class: 'top' }, el('span', {}, 'Text in this picture'),
      button('Copy text', () => copyText(data.text, 'Text copied')), button('Close', () => d.close())), el('pre', { id: 'source' }, data.text))
  } }, 'Read the text'))
}

$('all')?.addEventListener('click', async () => {
  // One click may start several downloads; browsers ask once. Spaced, because
  // Safari drops downloads that start in the same moment.
  for (const f of cfg.files) {
    const a = el('a', { href: `${f.path}?dl=1`, download: f.name })
    document.body.append(a)
    a.click()
    a.remove()
    await new Promise((r) => setTimeout(r, 400))
  }
})

const TEXT = ['text', 'markdown', 'csv', 'json', 'diff', 'html']
const VIEWS = {
  video: () => import('./view/media.js').then((m) => m.video(cfg)),
  audio: () => import('./view/media.js').then((m) => m.audio(cfg)),
  image: () => import('./view/image.js').then((m) => m.image(cfg)),
  pdf: () => import('./view/pdf.js').then((m) => m.pdf(cfg)),
  zip: () => import('./view/zip.js').then((m) => m.zip(cfg)),
  model: () => import('./view/model.js').then((m) => m.model(cfg)),
  file: () => import('./view/text.js').then((m) => m.sniff(cfg)),
}
const view = TEXT.includes(cfg.kind) ? () => import('./view/text.js').then((m) => m.text(cfg)) : VIEWS[cfg.kind]
let note
const start = () => view?.().catch((e) => {
  console.error(e)
  // The player or picture the server sent works without this page's extras. When
  // the browser cannot show the file, the view itself says so.
  if ($('media')) return
  // Text already sits in the page; everything else falls back to downloading.
  // An empty source is only the place kept for a file that never arrived.
  const source = $('source')
  if (!source || !cfg.complete && !source.textContent) return fallback(`This ${cfg.kind === 'zip' ? 'archive' : 'file'} could not be opened here.`)
  if (cfg.complete) return
  note?.remove()
  note = el('p', { class: 'note', role: 'alert' }, 'Only the first part could be loaded. ',
    button('Try again', () => { note.textContent = 'Loading the rest…'; start() }))
  source.after(note)
})
start()

export function fallback(message) {
  $('tools').hidden = true
  $('stage').replaceChildren(el('div', { class: 'card' },
    el('p', { class: 'ext' }, cfg.ext.slice(0, 5) || 'file'),
    el('p', { class: 'big' }, cfg.name),
    el('p', {}, message),
    el('a', { class: 'btn primary', href: '?dl=1' }, 'Download')))
}
