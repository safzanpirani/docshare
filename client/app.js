// The upload page: paste, drop or pick; what went up is listed below with its link.
import { ApiError, api, sendFile } from './up/send.js'

const MAX_DOC_BYTES = 400 * 1024 * 1024
const MAX_DOC_BYTES_ADMIN = 5_000_000_000 // 5 GB per file once unlocked
const RECENT_KEY = 'docshare.recent'
const MAX_RECENT = 200
const ADMIN_KEY_LS = 'docshare.adminkey'
const OWNER_KEY_LS = 'docshare.ownertoken'
const FORMAT_KEY_LS = 'docshare.imageformat'
const IMAGE_FORMATS = ['webp', 'png']

// Selected image output format, persisted across sessions. Anything
// unrecognised in storage falls back to webp rather than propagating a bad
// value into the content-type header.
function outputFormat() {
  const v = localStorage.getItem(FORMAT_KEY_LS)
  return IMAGE_FORMATS.includes(v) ? v : 'webp'
}

// Owner bypass: when an admin password is stored locally, send it so the
// server skips the per-IP daily upload cap. No-op header when unset.
function adminKey() { return localStorage.getItem(ADMIN_KEY_LS) || '' }
// Server's verdict on the stored key, plus the doc cap it grants. Both are
// filled in by refreshUsage(); the constants above are the pre-fetch guess.
let serverAdmin = false
let serverDocMax = 0

// Ownership token: a random secret minted once per browser and sent on every
// upload and on /api/mine. The server stores only its hash and uses it to
// decide which uploads are "mine". This replaces IP as the ownership signal —
// behind CGNAT or an office NAT, an IP is shared with strangers, who could
// otherwise list and delete each other's uploads.
function ownerToken() {
  let t = localStorage.getItem(OWNER_KEY_LS)
  if (!t) {
    const bytes = new Uint8Array(24)
    crypto.getRandomValues(bytes)
    t = btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
    localStorage.setItem(OWNER_KEY_LS, t)
  }
  return t
}

function adminHeaders(base) {
  const h = base ? { ...base } : {}
  const k = adminKey()
  if (k) h['x-admin-key'] = k
  h['x-owner-token'] = ownerToken()
  return h
}

const $ = (id) => document.getElementById(id)
const drop = $('drop')
const fileInput = $('file-input')
const dropStatus = $('drop-status')
const progress = $('progress')
const progressBar = $('progress-bar')
const recent = $('recent')
const recentEmpty = $('recent-empty')
const recentCount = $('recent-count')
const toastEl = $('toast')
const modal = $('modal')
const modalText = $('modal-text')
const modalBadge = $('modal-badge')

// ----- toast -----
let toastTimer
function toast(msg) {
  toastEl.textContent = msg
  toastEl.classList.add('show')
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 1600)
}

// ----- in-page confirm dialog (replaces native confirm()) -----
function confirmDialog({ title, message, confirmLabel = 'Confirm', danger = false }) {
  return new Promise((resolve) => {
    const back = $('confirm')
    const ok = $('confirm-ok')
    if (back.classList.contains('open')) return resolve(false)
    const cancel = $('confirm-cancel')
    $('confirm-title').textContent = title
    $('confirm-msg').textContent = message
    ok.textContent = confirmLabel
    ok.className = 'btn ' + (danger ? 'danger-solid' : 'primary')
    back.querySelector('.confirm-modal').classList.toggle('neutral', !danger)
    back.classList.add('open')
    const done = (val) => {
      back.classList.remove('open')
      ok.removeEventListener('click', onOk)
      cancel.removeEventListener('click', onCancel)
      back.removeEventListener('click', onBack)
      document.removeEventListener('keydown', onKey)
      resolve(val)
    }
    const onOk = () => done(true)
    const onCancel = () => done(false)
    const onBack = (e) => { if (e.target === back) done(false) }
    const onKey = (e) => {
      if (e.key === 'Escape') done(false)
    }
    ok.addEventListener('click', onOk)
    cancel.addEventListener('click', onCancel)
    back.addEventListener('click', onBack)
    document.addEventListener('keydown', onKey)
    // Enter presses the button in focus: never the one that deletes.
    ;(danger ? cancel : ok).focus()
  })
}

// ----- image lightbox -----
function openLightbox(src) {
  const lb = $('lightbox')
  $('lightbox-img').src = src
  lb.classList.add('open')
}
function closeLightbox() {
  $('lightbox').classList.remove('open')
  $('lightbox-img').src = ''
}
$('lightbox').addEventListener('click', closeLightbox)
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') closeLightbox() })

// ----- usage bars -----
function fmtBytes(b) {
  b = b || 0
  if (b < 1024) return b + ' B'
  if (b < 1024 * 1024) return (b / 1024).toFixed(0) + ' KB'
  if (b < 1024 * 1024 * 1024) return (b / 1024 / 1024).toFixed(b < 100 * 1024 * 1024 ? 1 : 0) + ' MB'
  return (b / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}
function setFill(el, pct) {
  el.style.width = Math.min(100, Math.max(0, pct)).toFixed(1) + '%'
  el.classList.toggle('near', pct >= 85)
}
async function refreshUsage() {
  try {
    const res = await fetch('/api/usage', { headers: adminHeaders() })
    if (!res.ok) return
    const u = await res.json()
    serverAdmin = u.admin === true
    serverDocMax = Number(u.docMax) || 0
    syncUnlockLabel()
    const d = u.daily, s = u.storage
    const dPct = Math.max(d.count / d.countMax, d.bytes / d.bytesMax) * 100
    $('usage-daily-val').textContent = `${d.count}/${d.countMax} files · ${fmtBytes(d.bytes)} / ${fmtBytes(d.bytesMax)}`
    setFill($('usage-daily-fill'), dPct)
    $('usage-storage-val').textContent = `${fmtBytes(s.used)} / ${fmtBytes(s.cap)}`
    setFill($('usage-storage-fill'), (s.used / s.cap) * 100)
    $('usage').hidden = false
  } catch {}
}

// ----- recent storage -----
function loadRecent() {
  try {
    const raw = localStorage.getItem(RECENT_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch { return [] }
}
function saveRecent(items) { localStorage.setItem(RECENT_KEY, JSON.stringify(items.slice(0, MAX_RECENT))) }
function pushRecent(item) {
  const items = loadRecent().filter((x) => x.id !== item.id)
  items.unshift(item)
  saveRecent(items)
  renderRecent()
}
function updateRecent(id, patch) {
  const items = loadRecent().map((x) => (x.id === id ? { ...x, ...patch } : x))
  saveRecent(items)
  renderRecent()
}
function removeRecent(...ids) {
  saveRecent(loadRecent().filter((x) => !ids.includes(x.id)))
  renderRecent()
}
function removeExpired() {
  const now = Date.now()
  saveRecent(loadRecent().filter((x) => x.expiresAt > now))
}

// Delete from the server, then drop it from local history.
async function deleteItem(item, btn) {
  const quotaNote = item.kind === 'doc' ? ', and refunds today’s quota when you’re the uploader' : ''
  const isSet = item.url.includes('/c/') // several files behind one link
  const count = item.count || parseInt(item.filename)
  const okToDelete = await confirmDialog({
    title: isSet ? 'Delete these files?' : 'Delete this file?',
    message: `${isSet ? `This link and ${count ? `its ${count}` : 'all its'} files` : `“${item.filename || item.id}”`} will be removed from the server. This frees storage${quotaNote}.`,
    confirmLabel: 'Delete',
    danger: true,
  })
  if (!okToDelete) return
  if (btn) { btn.disabled = true; btn.innerHTML = `${svgTrash()} ...` }
  try {
    const res = await fetch('/api/delete', {
      method: 'POST',
      headers: adminHeaders({ 'content-type': 'application/json' }),
      body: JSON.stringify({ id: item.id }),
    })
    const data = await res.json().catch(() => ({}))
    if (data.stillOnline) {
      const others = data.error === 'files_still_online' // the link itself is gone
      removeRecent(...data.fileIds, ...(others ? [item.id] : []))
      refreshUsage()
      setStatus(`still online: ${data.stillOnline.map((f) => f.filename).join(', ')} · ${others ? 'not uploaded by you' : 'delete the link again'}`, true)
      return
    }
    if (!res.ok && res.status !== 404) throw new Error(data.error || `http ${res.status}`)
    removeRecent(item.id, ...(data.fileIds || []))
    refreshUsage()
    toast(data.files ? `deleted the link and ${data.files} file${data.files === 1 ? '' : 's'}` : 'deleted')
  } catch (e) {
    toast(`delete failed: ${e.message}`)
    if (btn) { btn.disabled = false; btn.innerHTML = `${svgTrash()} Delete` }
  }
}

// ----- formatters -----
function expiresLabel(ms) {
  const diff = ms - Date.now()
  if (diff <= 0) return 'expired'
  const m = Math.floor(diff / 60000)
  if (m < 60) return `expires in ${m}m`
  const h = Math.floor(m / 60)
  if (h < 24) return `expires in ${h}h`
  return `expires in ${Math.floor(h / 24)}d`
}
function fmtUploadedAt(ms) {
  const d = new Date(ms)
  const date = d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' })
  const time = d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' })
  return `${date}, ${time} UTC`
}
function fmtSize(bytes) {
  if (!bytes) return ''
  if (bytes < 1024) return bytes + ' B'
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(0) + ' KB'
  if (bytes < 1024 * 1024 * 1024) return (bytes / 1024 / 1024).toFixed(1) + ' MB'
  return (bytes / 1024 / 1024 / 1024).toFixed(2) + ' GB'
}
// The cap the server will actually enforce for this caller, once /api/usage
// has answered; before that, guess from whether a key is stored.
function docLimit() {
  if (serverDocMax) return serverDocMax
  return adminKey() ? MAX_DOC_BYTES_ADMIN : MAX_DOC_BYTES
}
function extOf(name) {
  const m = /\.([a-z0-9]+)$/i.exec(name || '')
  return m ? m[1] : 'file'
}

// ----- copy helper -----
async function copy(text, msg = 'copied') {
  try {
    await navigator.clipboard.writeText(text)
    toast(msg)
  } catch {
    const ta = document.createElement('textarea')
    ta.value = text
    document.body.appendChild(ta)
    ta.select()
    document.execCommand('copy')
    ta.remove()
    toast(msg)
  }
}

// ----- render recent -----
function renderRecent() {
  removeExpired()
  const items = loadRecent()
  recentCount.textContent = items.length === 1 ? '1 link' : `${items.length} links`
  recentEmpty.style.display = items.length === 0 ? '' : 'none'
  recent.innerHTML = ''
  for (const item of items) recent.appendChild(itemEl(item))
}

const VIDEO_EXTS = new Set(['mp4', 'webm', 'mov', 'm4v', 'ogv', 'mkv'])
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'aac', 'wav', 'flac', 'oga', 'ogg', 'opus'])

// Code / text files get an inline syntax-highlighted preview. The map is
// extension → highlight.js language id; the value is just a hint (unknown
// langs fall back to auto-detect). Bytes are fetched and rendered as TEXT,
// never executed, so previewing an .html/.js/.svg is safe.
const PREVIEW_MAX_BYTES = 512 * 1024   // don't fetch big files for a preview
const PREVIEW_MAX_LINES = 2000         // cap rendered lines so highlight stays fast
const CODE_LANGS = {
  py: 'python', pyw: 'python', pyi: 'python',
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', tsx: 'typescript', mts: 'typescript', cts: 'typescript',
  json: 'json', jsonc: 'json', json5: 'json', geojson: 'json', ipynb: 'json',
  bat: 'dos', cmd: 'dos',
  ps1: 'powershell', psm1: 'powershell', psd1: 'powershell',
  vbs: 'vbscript', vb: 'vbnet', bas: 'vbnet',
  sh: 'bash', bash: 'bash', zsh: 'bash', ksh: 'bash', fish: 'bash', env: 'bash',
  rb: 'ruby', gemfile: 'ruby', rake: 'ruby',
  go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', kts: 'kotlin',
  c: 'c', h: 'c', cpp: 'cpp', cc: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp', hxx: 'cpp',
  cs: 'csharp', php: 'php', swift: 'swift', scala: 'scala', sc: 'scala',
  lua: 'lua', pl: 'perl', pm: 'perl', r: 'r', sql: 'sql',
  yaml: 'yaml', yml: 'yaml', toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini',
  properties: 'ini', editorconfig: 'ini', npmrc: 'ini',
  xml: 'xml', html: 'xml', htm: 'xml', xhtml: 'xml', svg: 'xml', plist: 'xml',
  xaml: 'xml', vue: 'xml', svelte: 'xml', astro: 'xml',
  css: 'css', scss: 'scss', sass: 'scss', less: 'less',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  txt: 'plaintext', text: 'plaintext', log: 'plaintext', csv: 'plaintext', tsv: 'plaintext',
  dockerfile: 'dockerfile', makefile: 'makefile', mk: 'makefile', cmake: 'cmake',
  gradle: 'groovy', groovy: 'groovy',
  diff: 'diff', patch: 'diff',
  tex: 'latex', dart: 'dart', ex: 'elixir', exs: 'elixir',
  erl: 'erlang', hrl: 'erlang', hs: 'haskell',
  clj: 'clojure', cljs: 'clojure', cljc: 'clojure', edn: 'clojure',
  m: 'objectivec', mm: 'objectivec', asm: 'x86asm', s: 'x86asm',
  fs: 'fsharp', fsx: 'fsharp', ml: 'ocaml', mli: 'ocaml',
  nim: 'nim', zig: 'zig', jl: 'julia', proto: 'protobuf',
  graphql: 'graphql', gql: 'graphql', gitignore: 'plaintext', dockerignore: 'plaintext',
}
// Some files carry the language in the *name* rather than an extension.
const CODE_NAMES = {
  dockerfile: 'dockerfile', makefile: 'makefile', '.gitignore': 'plaintext',
  '.env': 'bash', '.npmrc': 'ini', '.editorconfig': 'ini', gemfile: 'ruby',
  rakefile: 'ruby', 'cmakelists.txt': 'cmake',
}
function codeLangFor(item) {
  const name = (item.filename || '').toLowerCase()
  if (CODE_NAMES[name]) return CODE_NAMES[name]
  const ext = extOf(item.filename || '').toLowerCase()
  return CODE_LANGS[ext] || null
}

// Lazy-load highlight.js + dark theme once, the first time a code item is
// shown. The default esm entry only registers the ~common languages, so we
// additionally register the extras our map needs (dos/.bat, powershell/.ps1,
// vbscript/.vbs, and other non-common grammars). Unregistered langs still
// degrade to highlightAuto, so missing one isn't fatal.
const HLJS_EXTRA_LANGS = [
  'dos', 'powershell', 'vbscript', 'vbnet', 'dockerfile', 'scala', 'dart',
  'elixir', 'erlang', 'haskell', 'clojure', 'fsharp', 'ocaml', 'julia',
  'nim', 'zig', 'latex', 'x86asm', 'protobuf', 'cmake', 'groovy',
]
let hljsPromise = null
function getHljs() {
  if (!hljsPromise) {
    const link = document.createElement('link')
    link.rel = 'stylesheet'
    link.href = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.10.0/styles/github-dark.min.css'
    document.head.appendChild(link)
    const base = 'https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.10.0/es'
    hljsPromise = import(`${base}/highlight.min.js`).then(async (m) => {
      const hljs = m.default || m
      await Promise.all(HLJS_EXTRA_LANGS.map(async (name) => {
        if (hljs.getLanguage(name)) return
        try {
          const lm = await import(`${base}/languages/${name}.min.js`)
          hljs.registerLanguage(name, lm.default || lm)
        } catch { /* grammar unavailable — auto-detect will cover it */ }
      }))
      return hljs
    })
  }
  return hljsPromise
}

// /d/<id>/<name> → /w/<id>/<name>. Derived from the stored URL so entries
// saved before this page existed get a working link too.
function watchUrlFor(item) {
  try {
    const u = new URL(item.url, location.origin)
    u.pathname = u.pathname.replace(/^\/d\//, '/w/')
    u.search = ''
    return u.pathname
  } catch {
    return `/w/${item.id}`
  }
}
function absUrl(path) { return new URL(path, location.origin).href }

function itemEl(item) {
  const isDoc = item.kind !== 'image'
  const isSet = item.url.includes('/c/') // several files behind one link
  const ct = (isDoc && item.contentType) || ''
  const ext = extOf(item.filename || '').toLowerCase()
  // contentType may be missing on older localStorage entries or when the
  // browser didn't infer a MIME from the drop (CleanShot, screen-recorders).
  // Filename extension is the reliable fallback.
  const isVideo = isDoc && (ct.startsWith('video/') || VIDEO_EXTS.has(ext))
  const isAudio = isDoc && (ct.startsWith('audio/') || AUDIO_EXTS.has(ext))
  const isMedia = isVideo || isAudio
  const codeLang = isDoc && !isMedia && !isSet ? codeLangFor(item) : null
  const isCode = !!codeLang
  const isWide = isMedia || isCode

  const el = document.createElement('div')
  el.className = 'item' + (isWide ? ' media' : '')
  el.dataset.id = item.id

  if (isMedia) {
    // Full-width inline player for video/audio uploads.
    el.appendChild(mediaPlayerEl(item, isVideo ? 'video' : 'audio'))
  } else if (isCode) {
    // Full-width syntax-highlighted preview for code/text uploads.
    el.appendChild(codePreviewEl(item, codeLang))
  } else if (isDoc) {
    const thumb = document.createElement('div')
    thumb.className = 'thumb doc'
    thumb.innerHTML = svgFile() + '<div class="ext"></div>'
    thumb.lastChild.textContent = isSet ? `${item.count || parseInt(item.filename) || ''}×` : extOf(item.filename)
    el.appendChild(thumb)
  } else {
    const thumb = document.createElement('div')
    thumb.className = 'thumb'
    const img = document.createElement('img')
    img.src = item.url; img.alt = ''; img.loading = 'lazy'
    thumb.title = 'click to view full size'
    thumb.addEventListener('click', () => openLightbox(item.url))
    thumb.appendChild(img)
    el.appendChild(thumb)
  }

  const body = document.createElement('div')
  body.className = 'item-body'

  if (isDoc) {
    const fname = document.createElement('div')
    fname.className = 'fname'
    fname.textContent = item.filename || item.id
    fname.title = item.filename || item.id
    body.appendChild(fname)
  }

  // URL row
  const urlRow = document.createElement('div')
  urlRow.className = 'url-row'
  const urlEl = document.createElement('div')
  urlEl.className = 'url'
  urlEl.textContent = item.url
  urlRow.appendChild(urlEl)
  const urlCopy = document.createElement('button')
  urlCopy.className = 'url-copy'; urlCopy.title = 'copy URL'; urlCopy.innerHTML = svgCopy()
  urlCopy.addEventListener('click', () => copy(item.url, 'URL copied'))
  urlRow.appendChild(urlCopy)
  body.appendChild(urlRow)

  // actions
  const actions = document.createElement('div')
  actions.className = 'actions'

  const linkBtn = document.createElement('button')
  linkBtn.className = 'btn primary'
  linkBtn.innerHTML = `${svgCopy()} Copy link`
  linkBtn.addEventListener('click', () => copy(item.url, 'URL copied'))
  actions.appendChild(linkBtn)

  if (canShare) {
    const shareBtn = document.createElement('button')
    shareBtn.className = 'btn'
    shareBtn.innerHTML = `${svgShare()} Share`
    shareBtn.addEventListener('click', () => navigator.share({ url: item.url }).catch(() => undefined))
    actions.appendChild(shareBtn)
  }

  const qrBtn = document.createElement('button')
  qrBtn.className = 'btn'
  qrBtn.innerHTML = `${svgQr()} QR`
  qrBtn.addEventListener('click', () => showQr(item))
  actions.appendChild(qrBtn)

  const promptBtn = document.createElement('button')
  promptBtn.className = 'btn'
  promptBtn.innerHTML = `${svgCopy()} Prompt`
  promptBtn.addEventListener('click', () => {
    const line = isVideo ? `Watch this video: ${item.url}`
      : isAudio ? `Listen to this audio: ${item.url}`
      : isSet ? `Download and read these files: ${item.url}`
      : isDoc ? `Download and read this file: ${item.url}`
      : `Look at this image: ${item.url}`
    copy(line, 'prompt copied')
  })
  actions.appendChild(promptBtn)

  if (isSet) {
    const open = document.createElement('a')
    open.className = 'btn'
    open.href = item.url; open.target = '_blank'; open.rel = 'noopener'
    open.innerHTML = `${svgEye()} View`
    actions.appendChild(open)
  } else if (isDoc) {
    const dl = document.createElement('a')
    dl.className = 'btn'
    dl.href = item.url + (item.url.includes('?') ? '&' : '?') + 'dl=1'
    dl.setAttribute('download', item.filename || item.id)
    dl.innerHTML = `${svgDownload()} Download`
    actions.appendChild(dl)
  } else {
    const ocrBtn = document.createElement('button')
    ocrBtn.className = 'btn'
    ocrBtn.innerHTML = `${svgScan()} OCR`
    ocrBtn.addEventListener('click', () => runOcrFor(item, ocrBtn))
    actions.appendChild(ocrBtn)
  }

  if (isMedia) {
    // Full-page player. Separate URL from the copied one on purpose: /d/
    // stays the raw-bytes link agents get, /w/ is the human page.
    const watch = document.createElement('a')
    watch.className = 'btn'
    watch.href = watchUrlFor(item)
    watch.target = '_blank'
    watch.rel = 'noopener'
    watch.innerHTML = `${svgEye()} Watch`
    actions.appendChild(watch)

    const watchCopy = document.createElement('button')
    watchCopy.className = 'btn'
    watchCopy.innerHTML = `${svgCopy()} Watch link`
    watchCopy.addEventListener('click', () => copy(absUrl(watchUrlFor(item)), 'watch link copied'))
    actions.appendChild(watchCopy)
  }

  if (isCode) {
    // Styled full-page viewer (rendered markdown / highlighted code).
    const viewBtn = document.createElement('button')
    viewBtn.className = 'btn'
    viewBtn.innerHTML = `${svgEye()} View`
    viewBtn.addEventListener('click', () => {
      window.open(item.url, '_blank', 'noopener')
    })
    actions.appendChild(viewBtn)

    // Real, clean plain-text URL (like raw.githubusercontent.com) — no blob.
    const rawBtn = document.createElement('a')
    rawBtn.className = 'btn'
    rawBtn.href = item.url + (item.url.includes('?') ? '&' : '?') + 'raw=1'
    rawBtn.target = '_blank'
    rawBtn.rel = 'noopener'
    rawBtn.innerHTML = `${svgEye()} Raw`
    actions.appendChild(rawBtn)
  }

  const curlBtn = document.createElement('button')
  curlBtn.className = 'btn'
  curlBtn.innerHTML = `${svgCopy()} cURL`
  curlBtn.addEventListener('click', () => {
    // Re-derive the extension from the URL rather than trusting stored
    // state: entries saved before the PNG toggle existed have no `format`,
    // and the URL is always authoritative.
    const imgExt = (item.url.match(/\.(webp|png)(?:$|\?)/) || [])[1] || 'webp'
    const quote = (s) => `'${s.replaceAll("'", "'\\''")}'`
    const name = isDoc ? item.filename || item.id : `${item.id}.${imgExt}`
    copy(`curl -L -o ${quote(name)} ${quote(item.url)}`, 'cURL copied')
  })
  if (!isSet) actions.appendChild(curlBtn)

  const delBtn = document.createElement('button')
  delBtn.className = 'btn danger'
  delBtn.innerHTML = `${svgTrash()} Delete`
  delBtn.addEventListener('click', () => deleteItem(item, delBtn))
  actions.appendChild(delBtn)

  body.appendChild(actions)

  // meta
  const meta = document.createElement('div')
  meta.className = 'meta'
  const sizePart = item.size ? `<span class="sep">·</span>${fmtSize(item.size)}` : ''
  meta.innerHTML = `<span class="exp">${expiresLabel(item.expiresAt)}</span>${sizePart}<span class="sep">·</span>${fmtUploadedAt(item.uploadedAt)}`
  body.appendChild(meta)

  el.appendChild(body)
  return el
}

function mediaPlayerEl(item, kind) {
  const wrap = document.createElement('div')
  wrap.className = `media-preview ${kind}`
  const mediaTag = kind === 'video'
    ? `<video slot="media" src="${escapeAttr(item.url)}" preload="metadata" playsinline crossorigin="anonymous"></video>`
    : `<audio slot="media" src="${escapeAttr(item.url)}" preload="metadata" crossorigin="anonymous"></audio>`
  wrap.innerHTML = `
    <media-controller${kind === 'audio' ? ' audio' : ''}>
      ${mediaTag}
      <media-control-bar>
        <media-play-button></media-play-button>
        <media-mute-button></media-mute-button>
        <media-volume-range></media-volume-range>
        <media-time-display showduration></media-time-display>
        <media-time-range></media-time-range>
        ${kind === 'video' ? '<media-pip-button></media-pip-button><media-fullscreen-button></media-fullscreen-button>' : ''}
      </media-control-bar>
    </media-controller>
  `
  return wrap
}
function escapeAttr(s) {
  return String(s).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

// Inline syntax-highlighted preview for a code/text upload. The file is
// fetched (same-origin) and rendered as TEXT — never executed — and lazily,
// only once the card scrolls into view.
function codePreviewEl(item, lang) {
  const wrap = document.createElement('div')
  wrap.className = 'code-preview'

  const head = document.createElement('div')
  head.className = 'code-head'
  const label = document.createElement('span')
  label.className = 'code-lang'
  label.textContent = lang === 'plaintext' ? 'text' : lang
  head.appendChild(label)
  const copyBtn = document.createElement('button')
  copyBtn.className = 'code-copy'
  copyBtn.title = 'copy code'
  copyBtn.innerHTML = svgCopy()
  copyBtn.disabled = true
  head.appendChild(copyBtn)
  wrap.appendChild(head)

  const pre = document.createElement('pre')
  pre.className = 'code-body'
  const code = document.createElement('code')
  code.textContent = 'loading preview…'
  pre.appendChild(code)
  wrap.appendChild(pre)

  if (item.size && item.size > PREVIEW_MAX_BYTES) {
    code.textContent = `preview skipped — ${fmtSize(item.size)} file (over ${fmtSize(PREVIEW_MAX_BYTES)}). Download to view.`
    return wrap
  }

  let loaded = false
  const load = async () => {
    if (loaded) return
    loaded = true
    try {
      const res = await fetch(item.url)
      if (!res.ok) throw new Error(`http ${res.status}`)
      let text = await res.text()
      const lines = text.split('\n')
      let truncated = false
      if (lines.length > PREVIEW_MAX_LINES) {
        text = lines.slice(0, PREVIEW_MAX_LINES).join('\n')
        truncated = true
      }
      const hljs = await getHljs()
      let html
      try {
        // plaintext (.txt/.log + pasted snippets) → auto-detect so code
        // pasted as text still gets highlighted.
        html = (lang && lang !== 'plaintext' && hljs.getLanguage(lang))
          ? hljs.highlight(text, { language: lang, ignoreIllegals: true }).value
          : hljs.highlightAuto(text).value
      } catch {
        html = null
      }
      if (html != null) code.innerHTML = html
      else code.textContent = text
      code.classList.add('hljs')
      if (truncated) {
        const note = document.createElement('div')
        note.className = 'code-trunc'
        note.textContent = `… truncated to first ${PREVIEW_MAX_LINES} lines — download for the full file`
        wrap.appendChild(note)
      }
      copyBtn.disabled = false
      copyBtn.addEventListener('click', () => copy(text, truncated ? 'copied (truncated)' : 'code copied'))
    } catch (e) {
      code.textContent = `preview unavailable (${e.message})`
    }
  }

  // Lazy: only fetch + highlight when the card is actually on screen.
  if ('IntersectionObserver' in window) {
    const io = new IntersectionObserver((entries, obs) => {
      if (entries.some((en) => en.isIntersecting)) { obs.disconnect(); load() }
    }, { rootMargin: '200px' })
    io.observe(wrap)
  } else {
    load()
  }
  return wrap
}
const line = (d) => `<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${d}</svg>`
function svgShare() { return line('<path d="M12 3v12M8 7l4-4 4 4M5 12v7a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2v-7"/>') }
function svgQr() { return line('<path d="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h2v2h-2zM18 18h2v2h-2zM18 14h2M14 18v2"/>') }
function svgCopy() { return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"></rect><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"></path></svg>' }
function svgScan() { return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><line x1="7" y1="12" x2="17" y2="12"/></svg>' }
function svgDownload() { return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>' }
function svgFile() { return '<svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>' }
function svgTrash() { return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>' }
function svgEye() { return '<svg class="ico" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>' }

// ----- OCR (images only) -----
let ocrModalOwner = null
async function runOcrFor(item, btn) {
  if (item.ocr) { showOcr(item.ocr.text, 'cached locally'); return }
  btn.disabled = true
  btn.innerHTML = `${svgScan()} ...`
  try {
    const res = await fetch(`/api/ocr/${item.id}`, { method: 'POST' })
    const data = await res.json()
    if (!res.ok) throw new Error(data.error || 'ocr failed')
    updateRecent(item.id, { ocr: { text: data.text, ranAt: data.ranAt, cached: data.cached } })
    showOcr(data.text, data.cached ? 'cached' : `model: ${data.model || 'gemini'}`)
  } catch (e) {
    toast(`OCR failed: ${e.message}`)
  } finally {
    btn.disabled = false
    btn.innerHTML = `${svgScan()} OCR`
  }
}
function showOcr(text, badge) {
  modalText.textContent = text || '(no text detected)'
  modalBadge.textContent = badge || ''
  modal.classList.add('open')
  ocrModalOwner = text
}
$('modal-close').addEventListener('click', () => modal.classList.remove('open'))
modal.addEventListener('click', (e) => { if (e.target === modal) modal.classList.remove('open') })
$('modal-copy').addEventListener('click', () => { if (ocrModalOwner) copy(ocrModalOwner, 'text copied') })
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') modal.classList.remove('open') })

// ----- one upload -----
// Every way a file can go up tells the drop zone the same three things: how far it is, what it is doing, and how to stop it.
let stop
const eta = (s) => s < 5 ? 'a few seconds left' : s < 90 ? `${Math.ceil(s / 5) * 5} s left` : s < 5400 ? `${Math.round(s / 60)} min left` : `${Math.round(s / 3600)} h left`
function showProgress(share) {
  progress.classList.toggle('show', share !== undefined)
  if (share !== undefined) progressBar.style.width = `${(share * 100).toFixed(1)}%`
}
function speedometer(total, prefix) {
  let samples = [], told = 0, quiet = false
  return {
    bytes(sent) {
      const now = performance.now()
      samples = [...samples, [now, sent]].filter(([t]) => now - t < 6000)
      showProgress(sent / total)
      if (quiet || (now - told < 300 && sent < total)) return
      told = now
      const [t0, b0] = samples[0]
      const rate = now - t0 > 700 ? (sent - b0) / ((now - t0) / 1000) : 0
      setStatus(`${prefix}uploading ${Math.floor((sent / total) * 100)}% of ${fmtSize(total)}${rate > 0 ? ` · ${fmtSize(rate)}/s · ${eta((total - sent) / rate)}` : ''}`)
    },
    state(s) {
      quiet = s !== 'sending'
      if (s === 'retrying') setStatus(`${prefix}connection lost · trying again…`)
      if (s === 'finishing') setStatus(`${prefix}finishing…`)
    },
  }
}
async function countdown(seconds, prefix) {
  for (let s = seconds; s > 0; s--) {
    stop.signal.throwIfAborted()
    setStatus(`${prefix}trying again in ${s} s`)
    await new Promise((r) => setTimeout(r, 1000))
    stop.signal.throwIfAborted()
  }
}

// ----- refusals in words -----
function explain(e) {
  if (e.name === 'AbortError') return 'cancelled'
  const max = e.body?.max || docLimit()
  const words = {
    rate_limited: 'rate limited — wait a minute', daily_count: 'daily upload limit reached', daily_bytes: 'daily size limit reached',
    storage_full: 'service storage is full — delete a file or try later', too_large: `file too large (${fmtSize(max)} max)`,
    not_found: 'this upload has ended — try again',
    unsupported_format: 'image format rejected by server', format_mismatch: 'image format rejected by server',
  }
  if (words[e.code]) return words[e.code]
  if (e.message === 'network' || e.message === 'stalled' || e instanceof TypeError) return `connection lost${e.kept ? ' · what was sent is kept' : ''}`
  return e.code || e.message || 'upload failed'
}

// ----- image upload (through Worker) -----
async function uploadImage(file, prefix) {
  const fmt = outputFormat()
  setStatus(`${prefix}converting to ${fmt.toUpperCase()}…`)
  const { encodeImage } = await import('./up/images.js')
  const { blob: encoded, reduced } = await encodeImage(file, fmt)
  for (;;) {
    setStatus(`${prefix}uploading ${(encoded.size / 1024).toFixed(0)} KB…`)
    const res = await fetch('/api/upload', { method: 'POST', headers: adminHeaders({ 'content-type': encoded.type || `image/${fmt}` }), body: encoded, signal: stop.signal })
    const data = await res.json().catch(() => ({}))
    if (res.ok) return { kind: 'image', id: data.id, url: data.url, format: data.format, uploadedAt: data.uploadedAt, expiresAt: data.expiresAt, size: data.size, reduced }
    if (data.error !== 'rate_limited') throw new ApiError(res.status, data)
    await countdown(data.retryAfter || 60, prefix)
  }
}

// ----- make room -----
// A cap that blocks an upload can often be cleared by deleting the user's own
// older uploads. The server picks them (oldest first, only ones it can prove
// are yours) — ask it for the plan, show it, and only then delete.
const ROOM_ERRORS = new Set(['daily_count', 'daily_bytes', 'storage_full'])
async function offerMakeRoom(bytes) {
  const plan = await api('/api/make-room', adminHeaders(), { bytes, dryRun: true }).catch(() => ({}))
  stop.signal.throwIfAborted()
  const doomed = plan.wouldDelete || []
  if (!plan.fits || !doomed.length) return
  const names = doomed.map((i) => `“${i.filename || i.id}”`).join(', ')
  const noun = doomed.length === 1 ? 'upload' : `${doomed.length} uploads`
  const agreed = await confirmDialog({
    title: 'Make room for this upload?',
    message: `You've hit a limit. Deleting your oldest ${noun} (${names}) frees enough for this file.`,
    confirmLabel: 'Delete & upload',
    danger: true,
  })
  return agreed ? doomed.map((i) => i.id) : undefined
}

// ----- doc upload (in parts; a broken one goes on where it stopped) -----
async function uploadDoc(file, prefix) {
  const docMax = docLimit()
  if (!file.size) throw new Error('this file is empty')
  if (file.size > docMax) throw new Error(`file too large (${fmtSize(docMax)} max)`)
  setStatus(`${prefix}preparing upload…`)
  const facts = file.type.startsWith('video/') ? await (await import('./up/images.js')).videoFacts(file) : {}
  const begin = async () => {
    let evict // the uploads the person agreed to delete; the server takes no others
    for (;;) {
      stop.signal.throwIfAborted()
      try {
        const res = await api('/api/doc/multipart', adminHeaders(), { filename: file.name, size: file.size, contentType: file.type || 'application/octet-stream', makeRoom: !!evict, evict })
        for (const e of res.evicted || []) removeRecent(e.id)
        return res
      } catch (e) {
        stop.signal.throwIfAborted()
        if (e.code === 'rate_limited') {
          await countdown(e.body.retryAfter || 60, prefix)
          continue
        }
        // Also after a yes: what was agreed to may be gone or not enough by now.
        evict = ROOM_ERRORS.has(e.code) ? await offerMakeRoom(file.size) : undefined
        if (!evict) throw e
        setStatus('making room…')
      }
    }
  }
  const meter = speedometer(file.size, prefix)
  try {
    const done = await sendFile(file, { headers: adminHeaders(), begin, facts, signal: stop.signal, onProgress: meter.bytes, onState: meter.state })
    return { kind: 'doc', id: done.id, url: done.url, filename: done.filename, contentType: file.type || 'application/octet-stream', uploadedAt: done.uploadedAt, expiresAt: done.expiresAt, size: done.size || file.size }
  } finally {
    showProgress()
  }
}

// ----- dispatch -----
async function uploadOne(source, prefix) {
  let file = source
  if (source.folder) {
    const { zipFolder } = await import('./up/zip.js')
    const folder = await source.folder()
    setStatus(`${prefix}zipping ${folder.name}/ (${folder.files.length} file${folder.files.length === 1 ? '' : 's'})…`)
    try {
      file = await zipFolder(folder, docLimit(), (share) => { stop.signal.throwIfAborted(); showProgress(share); setStatus(`${prefix}zipping ${folder.name}/ ${Math.round(share * 100)}%…`) })
    } finally { showProgress() }
  } else if (source.open) file = await source.open()
  // GIFs may move and SVGs have no pixels: both go up as they are.
  if (/^image\/(png|jpe?g|webp|bmp|avif|heic|heif)$/.test(file.type)) {
    try { return await uploadImage(file, prefix) }
    catch (e) {
      if (!(e && e.message === 'cannot decode image')) throw e
      // undecodable image (e.g. some HEIC on desktop) — fall back to doc
    }
  }
  return uploadDoc(file, prefix)
}

// Phones allow copying only right after a tap; then the button does it.
const autocopy = (url, msg) => navigator.clipboard?.writeText(url).then(() => toast(msg), () => undefined)

// Accepts one or many files (drop / pick / paste). Uploads sequentially so
// the per-IP rate limits and progress bar stay sane. A folder arrives as
// { name, folder: () => Promise<folder> } and uploads as one zip; a file
// dropped next to it as { name, open: () => Promise<File> }.
let uploading = false
addEventListener('beforeunload', (e) => { if (uploading) e.preventDefault() })
async function groupLink(done) {
  // Collections share the image rate limit. Retry the link, not the files.
  const ids = done.map((d) => d.id)
  for (;;) {
    try {
      const c = await api('/api/collection', adminHeaders(), { ids })
      pushRecent({ kind: 'collection', id: c.id, url: c.url, filename: `${c.count} files, one link`, count: c.count, size: done.reduce((n, d) => n + d.size, 0), uploadedAt: c.uploadedAt, expiresAt: c.expiresAt })
      return c.url
    } catch (e) {
      if (e.code !== 'rate_limited') throw e
      await countdown(e.body.retryAfter || 60, 'group link · ')
    }
  }
}

async function handleFiles(files) {
  const list = Array.from(files || []).filter(Boolean)
  if (!list.length) return
  if (uploading) { toast('Upload in progress. Try again when it finishes.'); return }
  const multi = list.length > 1
  let added = 0
  again = []
  uploading = true
  retry.hidden = true
  cancel.hidden = false
  drop.classList.add('is-busy')
  try {
    for (const [i, f] of list.entries()) {
      if (f.uploaded) continue
      stop = new AbortController()
      try {
        const { reduced, ...item } = await uploadOne(f, multi ? `${i + 1}/${list.length} · ` : '')
        list[i] = { uploaded: item, reduced }
        added++
        pushRecent(item)
      } catch (e) {
        if (!stop.signal.aborted) {
          if (!(e instanceof ApiError)) console.error(e)
          if (multi) toast(`${f.name || 'file'}: ${explain(e)}`)
          else setStatus(explain(e), true)
        }
      }
      if (stop.signal.aborted) break
    }
    const done = list.flatMap((f) => f.uploaded || [])
    const remaining = list.length - done.length
    if (remaining) again = list
    if (stop.signal.aborted) {
      setStatus(multi ? `cancelled · ${done.length} uploaded` : 'cancelled')
      return
    }
    const reduced = list.filter((f) => f.reduced)
    if (multi) {
      let summary = `${done.length} uploaded${remaining ? ` · ${remaining} failed` : ''}`
      if (reduced.length) summary += ` · ${reduced.length} picture${reduced.length === 1 ? '' : 's'} made smaller`
      if (added && done.length > 1) {
        setStatus('creating group link…')
        try {
          const url = await groupLink(done)
          if (!remaining && !stop.signal.aborted) autocopy(url, `one link for ${done.length} files copied`)
        } catch {
          summary += stop.signal.aborted ? ' · group link cancelled' : ' · no group link'
        }
      }
      setStatus(summary, remaining > 0)
    } else if (added) {
      autocopy(done[0].url, 'uploaded · URL copied')
      setStatus(reduced.length ? `picture was too large · made smaller, ${reduced[0].reduced} px` : '')
    }
  } finally {
    uploading = false
    stop = undefined
    cancel.hidden = true
    drop.classList.remove('is-busy')
    retry.hidden = !again.length
    refreshUsage()
  }
}
let again = []
const cancel = $('cancel'), retry = $('retry')
cancel.addEventListener('click', (e) => { e.stopPropagation(); stop?.abort() })
retry.addEventListener('click', (e) => { e.stopPropagation(); if (!retry.hidden) handleFiles(again) })

// Paste raw text anywhere on the page → upload it as a .txt snippet.
function uploadSnippet(text) {
  const d = new Date()
  const two = (n) => String(n).padStart(2, '0')
  const stamp = `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${two(d.getHours())}-${two(d.getMinutes())}-${two(d.getSeconds())}`
  return handleFiles([new File([text], `snippet-${stamp}.txt`, { type: 'text/plain' })])
}

function setStatus(msg, isErr) {
  dropStatus.textContent = msg
  dropStatus.classList.toggle('error', !!isErr)
}

// ----- QR code and share sheet -----
async function showQr(item) {
  const { encode } = await import('uqr')
  const { data, size } = encode(item.url, { border: 2, ecc: 'M' })
  let path = ''
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (data[y][x]) path += `M${x} ${y}h1v1h-1z`
  $('qr-code').innerHTML = `<svg viewBox="0 0 ${size} ${size}" role="img" aria-label="QR code" shape-rendering="crispEdges"><path d="${path}"/></svg>`
  $('qr-url').textContent = item.url
  $('qr').classList.add('open')
}
$('qr').addEventListener('click', (e) => { if (e.target === $('qr') || e.target.closest('#qr-close')) $('qr').classList.remove('open') })
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') $('qr').classList.remove('open') })
const canShare = !!navigator.share && matchMedia('(pointer: coarse)').matches

// ----- input wiring -----
drop.addEventListener('click', () => { if (!uploading) fileInput.click() })
drop.addEventListener('keydown', (e) => {
  if (e.target === drop && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); if (!uploading) fileInput.click() }
})
fileInput.addEventListener('change', () => {
  if (fileInput.files?.length) handleFiles(fileInput.files)
  fileInput.value = ''
})
const folderInput = $('folder-input')
$('pick-folder').addEventListener('click', (e) => {
  // The drop zone is itself a click-to-browse target.
  e.preventDefault()
  e.stopPropagation()
  if (!uploading) folderInput.click()
})
folderInput.addEventListener('change', () => {
  const files = Array.from(folderInput.files || [])
  folderInput.value = ''
  if (!files.length) return
  handleFiles([{ name: files[0].webkitRelativePath.split('/')[0], folder: async () => (await import('./up/zip.js')).folderFromPicked(files) }])
})
// The busy drop zone ignores pointer events. Keep a second drop from opening the file over this page.
for (const type of ['dragover', 'drop']) window.addEventListener(type, (e) => {
  if (!uploading || !e.dataTransfer?.types.includes('Files')) return
  e.preventDefault()
  e.stopPropagation()
  if (type === 'drop') toast('Upload in progress. Try again when it finishes.')
}, true)
;['dragenter', 'dragover'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('is-drag') }))
;['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('is-drag') }))
drop.addEventListener('drop', (e) => {
  const dt = e.dataTransfer
  if (!dt) return
  // Grab entries during the event; the item list goes dead once it returns.
  const entries = Array.from(dt.items || [], (it) => (it.kind === 'file' && it.webkitGetAsEntry) ? it.webkitGetAsEntry() : null)
  if (entries.some((en) => en && en.isDirectory)) {
    handleFiles(entries.filter(Boolean).map((en) => en.isDirectory
      ? { name: en.name, folder: () => import('./up/zip.js').then((m) => m.readDirEntry(en)) }
      : { name: en.name, open: () => new Promise((res, rej) => en.file(res, rej)) }))
    return
  }
  if (dt.files?.length) handleFiles(dt.files)
})
window.addEventListener('paste', (e) => {
  const cd = e.clipboardData
  if (!cd) return
  const files = []
  for (const it of cd.items || []) {
    if (it.kind === 'file') { const f = it.getAsFile(); if (f) files.push(f) }
  }
  if (files.length) { handleFiles(files); return }
  // No file on the clipboard — treat pasted text as a snippet upload.
  const text = cd.getData('text')
  if (text && text.trim()) uploadSnippet(text)
})

function syncUnlockLabel() {
  const el = $('unlock-admin')
  if (!el) return
  if (!adminKey()) el.textContent = 'unlock'
  else el.textContent = serverAdmin ? 'unlocked ✓' : 'key not accepted'
}
$('unlock-admin').addEventListener('click', async (e) => {
  e.preventDefault()
  const cur = adminKey()
  const next = prompt(cur ? 'Admin password (blank to lock):' : 'Admin password to bypass the daily limit:', cur)
  if (next === null) return
  if (!next.trim()) {
    localStorage.removeItem(ADMIN_KEY_LS)
    serverAdmin = false
    syncUnlockLabel()
    refreshUsage()
    setStatus('locked')
    return
  }
  localStorage.setItem(ADMIN_KEY_LS, next.trim())
  setStatus('checking key…')
  await refreshUsage()
  if (serverAdmin) {
    setStatus(`admin unlocked · daily limit bypassed · ${fmtSize(docLimit())} per file`)
  } else {
    localStorage.removeItem(ADMIN_KEY_LS)
    syncUnlockLabel()
    setStatus('wrong admin password')
  }
})
syncUnlockLabel()

// Pull the server's view of uploads this IP (or all, when admin-unlocked) can
// claim, and merge them into local history so a fresh device sees them too.
async function syncFromServer() {
  const link = $('sync-server')
  if (link) { link.textContent = 'syncing…'; link.style.pointerEvents = 'none' }
  try {
    const res = await fetch('/api/mine', { headers: adminHeaders() })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) throw new Error(data.error || `http ${res.status}`)
    const server = Array.isArray(data.items) ? data.items : []
    const now = Date.now()
    const have = loadRecent()
    const byId = new Map(have.map((x) => [x.id, x]))
    for (const it of server) {
      if (!it || !it.id) continue
      if (it.expiresAt && it.expiresAt <= now) continue
      // Keep any richer local entry; otherwise adopt the server row.
      byId.set(it.id, { ...it, ...(byId.get(it.id) || {}) })
    }
    const merged = [...byId.values()].sort((a, b) => (b.uploadedAt || 0) - (a.uploadedAt || 0))
    saveRecent(merged)
    renderRecent()
    const added = merged.length - have.length
    setStatus(`synced ${server.length} from server${data.admin ? ' (all uploads)' : ''}${added > 0 ? ' · ' + added + ' new' : ''}`)
  } catch (err) {
    setStatus('sync failed: ' + err.message, true)
  } finally {
    if (link) { link.textContent = 'sync from server'; link.style.pointerEvents = '' }
  }
}
$('sync-server').addEventListener('click', (e) => { e.preventDefault(); syncFromServer() })

$('clear-recent').addEventListener('click', async (e) => {
  e.preventDefault()
  const ok = await confirmDialog({
    title: 'Clear local history?',
    message: 'This only clears the list shown here — it does not delete the uploads from the server.',
    confirmLabel: 'Clear',
    danger: false,
  })
  if (ok) {
    localStorage.removeItem(RECENT_KEY)
    renderRecent()
  }
})

setInterval(() => {
  document.querySelectorAll('.item').forEach((el) => {
    const item = loadRecent().find((x) => x.id === el.dataset.id)
    if (!item) return
    const exp = el.querySelector('.exp')
    if (exp) exp.textContent = expiresLabel(item.expiresAt)
  })
}, 30000)

// ----- image format toggle -----
function syncFormatUI() {
  const fmt = outputFormat()
  document.querySelectorAll('#format-seg button').forEach((b) => {
    b.classList.toggle('active', b.dataset.fmt === fmt)
    b.setAttribute('aria-pressed', String(b.dataset.fmt === fmt))
  })
  const sub = $('drop-sub')
  if (sub) {
    sub.textContent = fmt === 'png'
      ? 'images → PNG (lossless, larger) · any file ≤ 400 MB (5 GB unlocked) · 24h TTL · sent straight to storage'
      : 'images → WebP · any file ≤ 400 MB (5 GB unlocked) · 24h TTL · sent straight to storage'
  }
}
document.querySelectorAll('#format-seg button').forEach((b) => {
  b.addEventListener('click', (e) => {
    // The drop zone is itself a click-to-browse target.
    e.preventDefault()
    e.stopPropagation()
    localStorage.setItem(FORMAT_KEY_LS, b.dataset.fmt)
    syncFormatUI()
  })
})
syncFormatUI()

renderRecent()
refreshUsage()

// PWA: register the (no-op) service worker so the browser offers "Install".
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/sw.js').catch(() => {})
}
// Share target: shared text/links arrive as ?text / ?url → upload as snippet.
try {
  const sp = new URLSearchParams(location.search)
  const shared = sp.get('text') || sp.get('url')
  if (shared && shared.trim()) {
    history.replaceState(null, '', location.pathname)
    uploadSnippet(shared)
  }
} catch {}
