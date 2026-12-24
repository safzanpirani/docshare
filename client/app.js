import { fmtBytes, kindOf, timeLeft } from '../src/kind.ts'
import { $, button, copyText, el, icon, iconButton, segmented, showQr, toast, openDialog } from './ui.js'
import { ApiError, api, forget, sendFile } from './up/send.js'

const KEYS = { recent: 'docshare.recent', admin: 'docshare.adminkey', owner: 'docshare.ownertoken', format: 'docshare.imageformat' }
const MAX_RECENT = 200

// ---- who is uploading
function ownerToken() {
  let t = localStorage.getItem(KEYS.owner)
  if (!t) {
    t = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(24)))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    localStorage.setItem(KEYS.owner, t)
  }
  return t
}
const headers = () => {
  const key = localStorage.getItem(KEYS.admin)
  return { 'x-owner-token': ownerToken(), ...(key ? { 'x-admin-key': key } : {}) }
}

// ---- limits
let docMax = 400 * 1024 * 1024
let known // last /api/usage
async function refreshUsage() {
  const res = await fetch('/api/usage', { headers: headers() }).catch(() => undefined)
  if (!res?.ok) return
  known = await res.json()
  docMax = Number(known.docMax) || docMax
  const { daily: d, storage: s } = known
  $('today').textContent = known.admin ? 'No daily limit with the owner key' : `${d.count} of ${d.countMax} files, ${fmtBytes(d.bytes)} of ${fmtBytes(d.bytesMax)}`
  $('storage').textContent = `${fmtBytes(s.used)} of ${fmtBytes(s.cap)}`
  const hours = /\d+ hours/.exec($('limits').textContent)?.[0]
  const left = d.countMax - d.count
  const limits = $('limits')
  limits.classList.toggle('bad', !known.admin && left <= 0)
  limits.textContent = !known.admin && left <= 0 ? `You have used today's ${d.countMax} files. Pictures still work.`
    : `Up to ${fmtBytes(docMax).replace('.0', '').replace('.00', '')} each. Links work for ${hours}.${!known.admin && left <= 3 ? ` ${left} file${left === 1 ? '' : 's'} left today.` : ''}`
}

// ---- your uploads
function loadRecent() {
  try {
    const all = JSON.parse(localStorage.getItem(KEYS.recent) || '[]')
    return Array.isArray(all) ? all.filter((x) => !x.expiresAt || x.expiresAt > Date.now()) : []
  } catch { return [] }
}
function saveRecent(items) { localStorage.setItem(KEYS.recent, JSON.stringify(items.slice(0, MAX_RECENT))); paintRecent() }
const addRecent = (item) => saveRecent([item, ...loadRecent().filter((x) => x.id !== item.id)])
const dropRecent = (id) => saveRecent(loadRecent().filter((x) => x.id !== id))
const isCollection = (item) => item.url.includes('/c/')
const nameOf = (item) => item.filename || (item.kind === 'image' ? 'Picture' : item.id)

function thumb(item) {
  const name = item.filename || item.url
  const isImage = item.kind === 'image' || (!isCollection(item) && kindOf(name, item.contentType || '') === 'image' && item.size < 3e6)
  const ext = isCollection(item) ? `${parseInt(nameOf(item)) || ''}×` : (/\.([a-z0-9]{1,5})$/i.exec(name)?.[1] || 'file').toLowerCase()
  const box = el('a', { class: 'thumb', href: item.url, tabIndex: -1, 'aria-hidden': 'true' })
  if (isImage) box.append(el('img', { src: `${new URL(item.url).pathname}?raw=1`, alt: '', loading: 'lazy', onerror: () => box.replaceChildren(ext) }))
  else box.append(ext)
  return box
}

function recentRow(item) {
  const left = el('span', {}, item.expiresAt ? timeLeft(item.expiresAt, Date.now()) : '')
  const uploaded = new Date(item.uploadedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  const del = iconButton('trash', `Delete ${nameOf(item)}`, async () => {
    // A second press within three seconds deletes; no dialog in the way.
    if (!del.classList.contains('sure')) {
      del.classList.add('sure'); del.classList.remove('icon'); del.replaceChildren('Delete')
      setTimeout(() => { del.classList.remove('sure'); del.classList.add('icon'); del.replaceChildren(icon('trash')) }, 3000)
      return
    }
    del.disabled = true
    try {
      await api('/api/delete', headers(), { id: item.id })
    } catch (e) {
      if (e.status !== 404) { del.disabled = false; toast('Could not delete it. Try again.'); return }
    }
    dropRecent(item.id)
    refreshUsage()
    toast('Deleted')
  })
  const actions = [
    el('button', { class: 'btn wide', type: 'button', 'aria-label': `Copy link to ${nameOf(item)}`, onclick: () => copyText(item.url, 'Link copied') }, icon('copy'), el('span', {}, 'Copy link')),
    iconButton('qr', 'QR code', () => showQr(item.url), { class: 'btn icon mouse' }), del,
  ]
  return el('li', { class: 'row' }, thumb(item),
    el('div', { class: 'what' }, el('a', { class: 'title', href: item.url, title: nameOf(item) }, nameOf(item)),
      el('p', {}, left, ` · ${isCollection(item) ? '' : `${fmtBytes(item.size || 0)} · `}${uploaded}`)),
    el('div', { class: 'do' }, actions))
}
function paintRecent() {
  const items = loadRecent()
  $('recent-box').hidden = !items.length
  $('recent').replaceChildren(...items.map(recentRow))
}

async function sync() {
  const b = $('sync')
  b.classList.add('busy')
  try {
    const res = await fetch('/api/mine', { headers: headers() })
    if (!res.ok) throw new Error()
    const { items } = await res.json()
    const have = new Map(loadRecent().map((x) => [x.id, x]))
    let found = 0
    for (const it of items) { if (!have.has(it.id)) found++; have.set(it.id, { ...it, ...have.get(it.id) }) }
    // What the server no longer has was deleted elsewhere.
    const alive = new Set(items.map((i) => i.id))
    const merged = [...have.values()].filter((x) => alive.has(x.id) || Date.now() - x.uploadedAt < 60_000)
    saveRecent(merged.sort((a, z) => (z.uploadedAt || 0) - (a.uploadedAt || 0)))
    return found
  } catch { return -1 } finally { b.classList.remove('busy') }
}

// ---- plain words for refusals
function explain(e) {
  if (e.name === 'AbortError') return 'Cancelled'
  switch (e.code) {
    case 'daily_count': return `You have used today's ${e.body.limit} files. The count starts again at ${at(e.body.resetsAt)}.`
    case 'daily_bytes': return `You have used today's ${fmtBytes(e.body.limit)}. The count starts again at ${at(e.body.resetsAt)}.`
    case 'storage_full': return 'The storage is full. Delete one of your uploads, or try again later.'
    case 'too_large': return `This file is larger than ${fmtBytes(e.body.max || docMax)}.`
    case 'admin_required': return 'Uploads here need the owner key. Enter it under Settings.'
  }
  if (e.message === 'network' || e.message === 'stalled' || e instanceof TypeError) return 'The connection broke. What was sent is kept.'
  if (e instanceof ApiError) return `The server refused this upload (${e.code || e.status}).`
  return e.message
}
const at = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })

// ---- one upload = one row
class Upload {
  constructor(source) {
    this.source = source
    this.name = source.name || 'file'
    this.stop = new AbortController()
    this.note = el('p', {}, 'Waiting')
    this.fill = el('i')
    this.track = el('div', { class: 'track', role: 'progressbar', 'aria-label': this.name, 'aria-valuemin': 0, 'aria-valuemax': 100 }, this.fill)
    this.cancel = iconButton('close', `Cancel ${this.name}`, () => { this.stop.abort(); if (this.file) forget(this.file); this.row.remove(); this.gone = true })
    this.actions = el('div', { class: 'do' }, this.cancel)
    const ext = source.folder ? 'zip' : (/\.([a-z0-9]{1,5})$/i.exec(this.name)?.[1] || 'file').toLowerCase()
    this.row = el('li', { class: 'row' }, el('span', { class: 'thumb' }, ext), el('div', { class: 'what' }, el('span', { title: this.name }, this.name), this.note), this.actions, this.track)
  }
  say(text, bad = false) { this.note.textContent = text; this.note.classList.toggle('bad', bad) }
  progress(share) {
    this.share = share
    onDesk()
    this.fill.style.transform = `scaleX(${share})`
    this.track.setAttribute('aria-valuenow', Math.round(share * 100))
  }
  // Speed over the last few seconds, so the time left follows the line as it is now.
  bytes(sent, total) {
    const now = performance.now()
    this.samples = [...(this.samples || []), [now, sent]].filter(([t]) => now - t < 6000)
    this.progress(sent / total)
    if (this.quiet) return
    const [t0, b0] = this.samples[0]
    const rate = now - t0 > 700 ? (sent - b0) / ((now - t0) / 1000) : 0
    if (now - (this.told || 0) < 400 && sent < total) return
    this.told = now
    const secs = rate > 0 ? (total - sent) / rate : 0
    this.say(`${Math.floor((sent / total) * 100)}% of ${fmtBytes(total)}${rate > 0 ? ` · ${fmtBytes(rate)}/s · ${eta(secs)}` : ''}`)
  }
  state(s) {
    this.quiet = s !== 'sending'
    this.track.classList.toggle('stuck', s === 'retrying')
    if (s === 'retrying') this.say('The connection broke. Trying again…')
    if (s === 'finishing') this.say('Finishing…')
  }
}
// ---- the desk: a hand holds a sheet, the upload folds it, the hand throws it
let desk
let batch = []
function onDesk() {
  if (!desk || !batch.length) return
  desk.progress(batch.reduce((n, u) => n + (u.over ? 1 : u.share || 0), 0) / batch.length, batch.length > 1 ? `${batch.length} files` : batch[0].name)
}
import('./scene.ts').then((m) => { desk = m.desk($('sky'), $('scene')); document.body.classList.add('on'); onDesk() }).catch(() => undefined) // the flat sheet stays

// Phones allow copying only right after a tap: then the button on the ticket does it.
const copyQuietly = (url) => navigator.clipboard?.writeText(url).then(() => toast('Link copied'), () => undefined)

function showTicket(item) {
  const share = navigator.share && matchMedia('(pointer: coarse)').matches
  $('ticket').hidden = false
  $('ticket').replaceChildren(
    el('p', {}, nameOf(item)),
    el('a', { class: 'link', href: item.url }, item.url.replace(/^https?:\/\//, '').replace(/(\/[dc]\/[^/]+)\/.*$/, '$1')),
    el('div', { class: 'do' },
      share ? button('Send it', () => navigator.share({ url: item.url }).catch(() => undefined), { class: 'btn primary' }) : null,
      button('Copy link', () => copyText(item.url, 'Link copied'), { class: share ? 'btn' : 'btn primary' }),
      button('QR code', () => showQr(item.url), { class: 'btn mouse' })))
  $('ticket').style.animation = 'none'; void $('ticket').offsetWidth; $('ticket').style.animation = ''
  $('ticket').scrollIntoView({ block: 'nearest', behavior: 'smooth' })
}

const eta = (s) => (s < 5 ? 'a few seconds left' : s < 90 ? `${Math.ceil(s / 5) * 5} seconds left` : s < 5400 ? `${Math.round(s / 60)} minutes left` : `${Math.round(s / 3600)} hours left`)

async function waitForTurn(up, seconds) {
  for (let s = seconds; s > 0; s--) {
    up.say(`Starts in ${s} seconds. Two files can start each minute.`)
    await new Promise((r) => setTimeout(r, 1000))
    up.stop.signal.throwIfAborted()
  }
}

const ROOM = new Set(['daily_count', 'daily_bytes', 'storage_full'])
async function offerRoom(bytes) {
  let plan
  try { plan = await api('/api/make-room', headers(), { bytes, dryRun: true }) } catch { return false }
  const doomed = plan.wouldDelete || []
  if (!plan.fits || !doomed.length) return false
  return new Promise((done) => {
    let yes = false
    const d = openDialog('ask', el('div', { class: 'qr' }, el('h2', {}, `Delete ${doomed.length === 1 ? 'your oldest upload' : `your ${doomed.length} oldest uploads`}?`),
      el('p', {}, `You reached a limit. This makes room: ${doomed.map((i) => i.filename || i.id).join(', ')}`),
      el('div', { class: 'pick' }, button('Keep', () => d.close()), ' ', button('Delete and upload', () => { yes = true; d.close() }, { class: 'btn primary' }))))
    d.addEventListener('close', () => done(yes))
  })
}

const converted = (file) => /^image\/(png|jpe?g|webp|bmp|avif|heic|heif)$/.test(file.type) && format() !== 'original'
const format = () => { const f = localStorage.getItem(KEYS.format); return ['webp', 'png', 'original'].includes(f) ? f : 'webp' }

async function run(up) {
  let file = up.source.folder ? await zipped(up) : up.source.open ? await up.source.open() : up.source
  up.file = file
  if (!file.size) throw new Error('This file is empty.')
  if (converted(file)) {
    try { return await sendPicture(up, file) } catch (e) {
      // e.g. HEIC where the browser cannot read it: send the original.
      if (e.message !== 'cannot decode image') throw e
    }
  }
  if (file.size > docMax) throw new ApiError(413, { error: 'too_large', max: docMax })
  const facts = file.type.startsWith('video/') ? await (await import('./up/images.js')).videoFacts(file)
    : file.type.startsWith('image/') ? await createImageBitmap(file).then((b) => ({ media: { width: b.width, height: b.height } }), () => ({})) : {}
  const begin = async (makeRoom = false) => {
    for (;;) {
      try {
        const res = await api('/api/doc/multipart', headers(), { filename: file.name, size: file.size, contentType: file.type || 'application/octet-stream', makeRoom })
        for (const e of res.evicted || []) dropRecent(e.id)
        return res
      } catch (e) {
        if (e.code === 'rate_limited') { await waitForTurn(up, e.body.retryAfter || 60); continue }
        if (!makeRoom && ROOM.has(e.code) && await offerRoom(file.size)) return begin(true)
        throw e
      }
    }
  }
  up.say('Starting…')
  const done = await sendFile(file, { headers: headers(), begin, facts, signal: up.stop.signal, onProgress: (n) => up.bytes(n, file.size), onState: (s) => up.state(s) })
  return { kind: 'doc', id: done.id, url: done.url, filename: done.filename, contentType: file.type || 'application/octet-stream', size: done.size, uploadedAt: done.uploadedAt, expiresAt: done.expiresAt }
}

async function zipped(up) {
  const { zipFolder } = await import('./up/zip.js')
  const zip = await zipFolder(await up.source.folder(), docMax, (share) => { up.progress(share); up.say(`Packing ${Math.round(share * 100)}%`) })
  up.progress(0)
  return zip
}

async function sendPicture(up, file) {
  up.say('Converting…')
  const { encodeImage } = await import('./up/images.js')
  const blob = await encodeImage(file, format())
  for (;;) {
    up.say(`Sending ${fmtBytes(blob.size)}`)
    up.progress(0.6)
    const res = await fetch('/api/upload', { method: 'POST', headers: { ...headers(), 'content-type': blob.type }, body: blob, signal: up.stop.signal })
    const data = await res.json().catch(() => ({}))
    if (res.ok) return { kind: 'image', id: data.id, url: data.url, format: data.format, filename: file.name && !/^image\.\w+$/.test(file.name) ? file.name : undefined, size: data.size, uploadedAt: data.uploadedAt, expiresAt: data.expiresAt }
    if (data.error !== 'rate_limited') throw new ApiError(res.status, data)
    for (let s = data.retryAfter || 60; s > 0; s--) { up.say(`Starts in ${s} seconds. Six pictures can start each minute.`); await new Promise((r) => setTimeout(r, 1000)); up.stop.signal.throwIfAborted() }
  }
}

// ---- many at once
let busy = 0
addEventListener('beforeunload', (e) => { if (busy) e.preventDefault() })

async function start(sources) {
  const ups = sources.filter(Boolean).map((s) => new Upload(s))
  if (!ups.length) return
  $('active').prepend(...ups.map((u) => u.row))
  $('scene').scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  $('ticket').hidden = true
  batch = ups
  onDesk()
  busy++
  const results = new Array(ups.length)
  const attempt = async (u, i) => {
    u.stop = new AbortController()
    try {
      results[i] = await run(u)
      u.over = true
      onDesk()
      addRecent(results[i])
      u.row.remove()
    } catch (e) {
      if (u.gone) return
      if (e.name !== 'AbortError' && !(e instanceof ApiError)) console.error(e)
      u.track.classList.add('stuck')
      u.say(explain(e), true)
      const again = iconButton('retry', `Try ${u.name} again`, async () => {
        again.remove(); u.track.classList.remove('stuck'); u.quiet = false; busy++
        await attempt(u, i); busy--; refreshUsage()
        if (results[i] && ups.length === 1) { showTicket(results[i]); copyQuietly(results[i].url) }
      })
      u.actions.prepend(again)
    }
  }
  // Two files at a time: each already uses several connections.
  const queue = ups.map((u, i) => [u, i])
  await Promise.all([0, 1].map(async () => { for (let next; (next = queue.shift());) if (!next[0].gone) await attempt(...next) }))
  busy--
  refreshUsage()
  const done = results.filter(Boolean)
  if (batch === ups) { batch = []; if (done.length) await Promise.race([desk?.fly(), new Promise((r) => setTimeout(r, 2600))]); else desk?.open() }
  if (done.length === 1 && ups.length === 1) { showTicket(done[0]); copyQuietly(done[0].url); return }
  if (done.length > 1) {
    // Several files dropped together also get one link for all of them.
    try {
      const c = await api('/api/collection', headers(), { ids: done.map((d) => d.id) })
      const all = { kind: 'doc', id: c.id, url: c.url, filename: `${c.count} files`, count: c.count, size: done.reduce((n, d) => n + d.size, 0), contentType: 'application/json', uploadedAt: c.uploadedAt, expiresAt: c.expiresAt }
      addRecent(all)
      showTicket(all)
      copyQuietly(c.url)
    } catch { toast(`${done.length} files uploaded`) }
  }
}

// ---- ways in
for (const way of ['pick', 'scene']) $(way).addEventListener('click', () => $('file-input').click())
$('pick-folder').addEventListener('click', () => $('folder-input').click())
if (!('webkitdirectory' in HTMLInputElement.prototype) || matchMedia('(pointer: coarse)').matches) $('pick-folder').hidden = true
$('file-input').addEventListener('change', (e) => { const files = [...e.target.files]; e.target.value = ''; start(files) })
$('folder-input').addEventListener('change', async (e) => {
  const files = [...e.target.files]
  e.target.value = ''
  if (!files.length) return
  const { folderFromPicked } = await import('./up/zip.js')
  const folder = folderFromPicked(files)
  start([{ name: folder.name, folder: async () => folder }])
})

let depth = 0
const catcher = $('catch')
const hasFiles = (e) => [...(e.dataTransfer?.types || [])].some((t) => t === 'Files' || t === 'text/plain')
addEventListener('dragenter', (e) => { if (hasFiles(e)) { depth++; catcher.classList.add('on'); desk?.near(true) } })
addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; catcher.classList.remove('on'); desk?.near(false) } })
addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy' } })
addEventListener('drop', (e) => {
  e.preventDefault()
  depth = 0
  catcher.classList.remove('on')
  desk?.near(false)
  const dt = e.dataTransfer
  // Entries must be taken now; the list is dead once this handler returns.
  const entries = [...(dt.items || [])].map((it) => (it.kind === 'file' ? it.webkitGetAsEntry?.() : null)).filter(Boolean)
  if (entries.some((x) => x.isDirectory)) {
    start(entries.map((x) => x.isDirectory
      ? { name: x.name, folder: () => import('./up/zip.js').then((m) => m.readDirEntry(x)) }
      : { name: x.name, open: () => new Promise((done, fail) => x.file(done, fail)) }))
  } else if (dt.files.length) start([...dt.files])
  else if (dt.getData('text/plain').trim()) snippet(dt.getData('text/plain'))
})

function snippet(text) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)
  start([new File([text], `snippet-${stamp}.txt`, { type: 'text/plain' })])
}
addEventListener('paste', (e) => {
  if (/^(INPUT|TEXTAREA)$/.test(document.activeElement?.tagName)) return
  const files = [...(e.clipboardData?.items || [])].filter((i) => i.kind === 'file').map((i) => i.getAsFile()).filter(Boolean)
  if (files.length) return start(files)
  const text = e.clipboardData?.getData('text') || ''
  if (text.trim()) snippet(text)
})

// The installed app receives shared text and links as query parameters.
const shared = new URLSearchParams(location.search)
const sharedText = ['title', 'text', 'url'].map((k) => shared.get(k)).filter(Boolean).join('\n')
if (sharedText) { history.replaceState(null, '', '/'); snippet(sharedText) }
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => undefined)

// ---- settings
$('format').append(segmented('Pictures upload as', [['webp', 'WebP'], ['png', 'PNG'], ['original', 'Original file']], format(), (f) => localStorage.setItem(KEYS.format, f)))
$('key-form').addEventListener('submit', async (e) => {
  e.preventDefault()
  const key = $('key').value.trim()
  if (!key) { localStorage.removeItem(KEYS.admin); $('key').placeholder = 'Not set'; await refreshUsage(); toast('Owner key removed'); return }
  localStorage.setItem(KEYS.admin, key)
  await refreshUsage()
  $('key').value = ''
  if (known?.admin) { $('key').placeholder = 'Saved'; toast('Owner key saved') } else { localStorage.removeItem(KEYS.admin); await refreshUsage(); toast('This key is not right') }
})
if (localStorage.getItem(KEYS.admin)) $('key').placeholder = 'Saved'
$('sync').append(icon('retry'))
$('sync').addEventListener('click', async () => { const n = await sync(); toast(n < 0 ? 'Could not reach the server' : n ? `${n} more upload${n === 1 ? '' : 's'}` : 'Nothing new') })

paintRecent()
refreshUsage()
setInterval(paintRecent, 60_000)
addEventListener('storage', (e) => { if (e.key === KEYS.recent) paintRecent() })
