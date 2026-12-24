// The one page every shared file is shown in: a bar with the name, the facts
// and the actions, and the file underneath. Server-rendered; the script under
// /_a/ only adds what HTML cannot do (zoom, search, folding, waveforms).
//
// Uploaded content is hostile and this page lives on the origin that holds the
// owner token. The policy therefore names one script folder (/_a/, build output)
// instead of 'self': an uploaded .js is served from /d/ and can never load here,
// even if markup from a file got past the sanitizer.

import { ASSETS, PRELOAD, PAGE_CSS, PAGE_CSS_HASH } from './generated'
import { fileExt, htmlEscape } from './http'
import { fmtBytes, isTextKind, kindLabel, timeLeft, type Kind } from './kind'

export type SharedFile = {
  id: string
  filename: string
  contentType: string
  kind: Kind
  size: number
  uploadedAt: number
  expiresAt: number // 0 when the file has no end date
  path: string // share path without a query: /d/<id>/<name> or /i/<id>.webp
  width?: number
  height?: number
  duration?: number
  poster?: boolean
}

export type Site = { origin: string; name: string }

// Text up to this size travels inside the page, so a small file needs no second
// request and reads without scripts. Bigger files send their first part.
export const EMBED_BYTES = 256 * 1024

// A policy names this site without a scheme, which means "as this page was
// loaded": https on the live site, http under a local dev server.
const host = (origin: string) => origin.replace(/^https?:\/\//, '')
export const scriptFolder = (origin: string) => `${host(origin)}/_a/`

export function pageCsp(origin: string, kind: Kind | 'none' | 'collection'): string {
  const scripts = scriptFolder(origin)
  return [
    "default-src 'none'",
    `script-src ${scripts}`,
    `style-src '${PAGE_CSS_HASH}'`,
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "connect-src 'self' blob:",
    ...(kind === 'pdf' ? [`worker-src ${scripts}`, 'font-src data: blob:'] : []),
    ...(kind === 'html' ? ["frame-src 'self'"] : []),
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
}

// A sandboxed page has no storage, and reading window.localStorage throws, which
// stops many small apps before they draw. They get one that forgets.
export const PREVIEW_PRELUDE = `<!doctype html><script>for(const k of ['localStorage','sessionStorage']){const m=new Map(),s={getItem:k=>m.has(k=String(k))?m.get(k):null,setItem(k,v){m.set(String(k),String(v))},removeItem(k){m.delete(String(k))},clear(){m.clear()},key:i=>[...m.keys()][i]??null,get length(){return m.size}};Object.defineProperty(window,k,{value:s})}document.currentScript.remove()</script>`

// An uploaded HTML file, shown inside the page's frame. `sandbox` without
// allow-same-origin gives it an origin of its own: its scripts run, but cannot
// read this site's storage, pages or uploads. It may load what a web page
// normally loads, because reports often pull a chart library or a font.
export function previewCsp(origin: string): string {
  return [
    'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals',
    "default-src https: data: blob: 'unsafe-inline' 'unsafe-eval'",
    "form-action 'none'",
    `frame-ancestors ${host(origin)}`,
  ].join('; ')
}

// The file's own bytes. If a browser opens them directly it may play or show
// this file and save it, and nothing else; no script ever runs.
//
// Video and audio go without `sandbox`: Safari draws the controls of its media
// page with scripts of its own, which a sandbox stops. Under nosniff a browser
// never reads these types as a document, so nothing in them could run anyway.
export function rawCsp(origin: string, contentType: string): string {
  const files = `${host(origin)}/d/ ${host(origin)}/i/`
  return `default-src 'none'; media-src ${files}; img-src ${files}; style-src 'unsafe-inline'${/^(video|audio)\//.test(contentType) ? '' : '; sandbox allow-downloads'}`
}

const ICONS = {
  home: '<path d="M5 3.5h6.5L15 7v9.5H5z"/><path d="M11.5 3.5V7H15M7.5 11h5M10 8.8V13.2" />',
  copy: '<rect x="7" y="7" width="9.5" height="9.5" rx="2"/><path d="M13 7V5a1.5 1.5 0 0 0-1.5-1.5H5A1.5 1.5 0 0 0 3.5 5v6.5A1.5 1.5 0 0 0 5 13h2"/>',
  download: '<path d="M10 3.5v9M6.3 9.2 10 12.9l3.7-3.7M4 16.5h12"/>',
  more: '<path d="M4.5 10h.01M10 10h.01M15.5 10h.01" stroke-width="2.6"/>',
}
export function icon(name: keyof typeof ICONS): string {
  return `<svg viewBox="0 0 20 20" aria-hidden="true">${ICONS[name]}</svg>`
}

function head(site: Site, title: string, script: string, extra = '', preload: string[] = []): string {
  return `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="robots" content="noindex">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" media="(prefers-color-scheme: light)" content="#ffffff">
<meta name="theme-color" media="(prefers-color-scheme: dark)" content="#151618">
<title>${htmlEscape(title)}</title>
<link rel="icon" href="/icon-192.png">
${extra}<style>${PAGE_CSS}</style>
<script type="module" src="${script}"></script>
${preload.map((p) => `<link rel="modulepreload" href="${p}">\n`).join('')}</head>`
}

function meta(property: string, content: string | number | undefined): string {
  if (content === undefined || content === '') return ''
  const attr = property.startsWith('twitter:') ? 'name' : 'property'
  return `<meta ${attr}="${property}" content="${htmlEscape(String(content))}">\n`
}

function utc(ms: number): string {
  return new Date(ms).toLocaleString('en-GB', {
    day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit', timeZone: 'UTC',
  }) + ' UTC'
}

// Chat apps re-encode or drop very large pictures, so those fall back to the
// site card.
const CARD_IMAGE_MAX = 8 * 1024 * 1024

function cardTags(site: Site, f: SharedFile): string {
  const page = site.origin + f.path
  const facts = `${kindLabel(f.filename, f.kind)}, ${fmtBytes(f.size)}.${f.expiresAt ? ` Available until ${utc(f.expiresAt)}.` : ''}`
  const picture = f.kind === 'image' && f.size <= CARD_IMAGE_MAX && !/\.(heic|heif|svg)$/i.test(f.filename)
    ? `${page}?raw=1`
    : f.poster ? `${site.origin}/p/${f.id}.jpg` : ''
  return meta('og:site_name', site.name)
    + meta('og:title', f.filename)
    + meta('og:description', facts)
    + meta('og:url', page)
    + meta('og:type', f.kind === 'video' ? 'video.other' : 'website')
    + meta('og:image', picture || `${site.origin}/og.png`)
    + (picture ? meta('og:image:width', f.width) + meta('og:image:height', f.height) : '')
    + (f.kind === 'video'
      ? meta('og:video', `${page}?raw=1`) + meta('og:video:type', f.contentType)
        + meta('og:video:width', f.width) + meta('og:video:height', f.height)
      : '')
    + (f.kind === 'audio' ? meta('og:audio', `${page}?raw=1`) + meta('og:audio:type', f.contentType) : '')
    + meta('twitter:card', picture ? 'summary_large_image' : 'summary')
}

// Long names keep their end visible: "a-very-long….final.mp4" beats "a-very-lon…".
function nameHtml(filename: string): string {
  const cut = filename.length > 28 ? filename.length - 12 : filename.length
  const headPart = htmlEscape(filename.slice(0, cut))
  const tail = filename.slice(cut)
  return `<h1 title="${htmlEscape(filename)}"><span>${headPart}</span>${tail ? `<b>${htmlEscape(tail)}</b>` : ''}</h1>`
}

function bar(site: Site, title: string, facts: string[], actions: string): string {
  return `<header class="bar">
<a class="home" href="/" aria-label="${htmlEscape(site.name)}" title="${htmlEscape(site.name)}">${icon('home')}</a>
<div class="name">${title}<p class="facts">${facts.filter(Boolean).join('')}</p></div>
<div class="actions">${actions}</div>
</header>`
}

function leftFact(expiresAt: number, now: number): string {
  if (!expiresAt) return ''
  return `<time datetime="${new Date(expiresAt).toISOString()}" title="${utc(expiresAt)}" id="left">${timeLeft(expiresAt, now)}</time>`
}

const copyButton = `<button class="btn primary" id="copy" type="button">${icon('copy')}<span>Copy link</span></button>`
const moreMenu = (items: string) => `<details class="menu" id="more"><summary class="btn icon" aria-label="More">${icon('more')}</summary><div class="items">${items}</div></details>`

function stage(f: SharedFile): string {
  const raw = htmlEscape(`${f.path}?raw=1`)
  const box = f.width && f.height ? ` width="${f.width}" height="${f.height}"` : ''
  switch (f.kind) {
    case 'video': {
      // Safari paints nothing before the first play unless the URL seeks.
      const src = f.poster ? raw : `${raw}#t=0.001`
      return `<div class="screen"><video id="media" controls playsinline preload="metadata"${box}${f.poster ? ` poster="/p/${f.id}.jpg"` : ''} src="${src}"></video></div>`
    }
    case 'audio':
      return `<div class="sound"><canvas id="wave" hidden></canvas><audio id="media" controls preload="metadata" src="${raw}"></audio></div>`
    case 'image':
      return `<div class="screen photo"><img id="media" alt="${htmlEscape(f.filename)}"${box} src="${raw}"></div>`
    case 'html':
      return `<iframe id="preview" class="web" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals" src="${htmlEscape(`${f.path}?preview=1`)}" title="${htmlEscape(f.filename)}"></iframe>`
    case 'pdf':
    case 'zip':
    case 'model':
      return `<div class="wait" role="status">Opening…</div>`
    default:
      return ''
  }
}

export function fileCard(f: SharedFile): string {
  return `<div class="card"><p class="ext">${htmlEscape(fileExt(f.filename).slice(0, 5) || 'file')}</p>
<p class="big">${htmlEscape(f.filename)}</p><p>${htmlEscape(kindLabel(f.filename, f.kind))}, ${fmtBytes(f.size)}</p>
<a class="btn primary" href="?dl=1">${icon('download')}Download</a></div>`
}

export type Embedded = { text: string; complete: boolean }

export function filePage(site: Site, f: SharedFile, embedded?: Embedded, now = Date.now()): string {
  const cfg = JSON.stringify({
    id: f.id, name: f.filename, ext: fileExt(f.filename), kind: f.kind, type: f.contentType, size: f.size,
    expiresAt: f.expiresAt, url: site.origin + f.path, path: f.path, complete: embedded?.complete ?? false,
  }).replace(/</g, '\\u003c')
  const text = isTextKind(f.kind)
  // The parser drops a leading newline and turns a bare \r into a line break;
  // the first is why one is added, the second would tear progress bars apart.
  const source = embedded ? `<pre id="source">\n${htmlEscape(embedded.text).replace(/\r/g, '&#13;')}</pre>` : ''
  const facts = [
    leftFact(f.expiresAt, now),
    `<span>${fmtBytes(f.size)}</span>`,
    `<span class="type">${htmlEscape(kindLabel(f.filename, f.kind))}</span>`,
    '<span id="fact"></span>',
  ]
  const actions = copyButton
    + `<a class="btn" id="download" href="?dl=1">${icon('download')}<span>Download</span></a>`
    + moreMenu(`<a href="?raw=1">Open raw</a><button type="button" id="qr">QR code</button>`)
  return `${head(site, f.filename, ASSETS['view.js'], cardTags(site, f), PRELOAD[f.kind])}
<body class="k-${f.kind}">
${bar(site, nameHtml(f.filename), facts, actions)}
<div class="tools" id="tools"${text ? '' : ' hidden'}></div>
<main id="stage">${f.kind === 'file' ? fileCard(f) : stage(f)}${source}</main>
<script type="application/json" id="cfg">${cfg}</script>
</body></html>`
}

export type CollectionItem = {
  id: string
  filename: string
  size: number
  contentType: string
  path: string
  kind: Kind
}

export function collectionPage(site: Site, c: { id: string; items: CollectionItem[]; expiresAt: number }, now = Date.now()): string {
  const total = c.items.reduce((n, i) => n + i.size, 0)
  const title = `${c.items.length} files`
  const cfg = JSON.stringify({
    id: c.id, name: title, kind: 'collection', expiresAt: c.expiresAt, url: `${site.origin}/c/${c.id}`,
    files: c.items.map((i) => ({ name: i.filename, path: i.path })),
  }).replace(/</g, '\\u003c')
  const shown = c.items.find((i) => i.kind === 'image' && i.size <= CARD_IMAGE_MAX)
  const tags = meta('og:site_name', site.name) + meta('og:title', title)
    + meta('og:description', c.items.slice(0, 6).map((i) => i.filename).join(', '))
    + meta('og:image', shown ? `${site.origin}${shown.path}?raw=1` : `${site.origin}/og.png`)
    + meta('twitter:card', shown ? 'summary_large_image' : 'summary')
  const pictures = c.items.filter((i) => i.kind === 'image')
  const rest = c.items.filter((i) => i.kind !== 'image')
  const grid = pictures.length
    ? `<div class="grid">${pictures.map((i) => `<a href="${htmlEscape(i.path)}"><img loading="lazy" alt="${htmlEscape(i.filename)}" src="${htmlEscape(i.path)}?raw=1"></a>`).join('')}</div>`
    : ''
  const list = rest.length
    ? `<ul class="files">${rest.map((i) => `<li><a href="${htmlEscape(i.path)}"><b>${htmlEscape(i.filename)}</b><span>${htmlEscape(kindLabel(i.filename, i.kind))}</span><span>${fmtBytes(i.size)}</span></a></li>`).join('')}</ul>`
    : ''
  return `${head(site, title, ASSETS['view.js'], tags)}
<body class="collection">
${bar(site, `<h1><span>${title}</span></h1>`, [leftFact(c.expiresAt, now), `<span>${fmtBytes(total)}</span>`],
    `${copyButton}<button class="btn" id="all" type="button">${icon('download')}<span>Download all</span></button>${moreMenu('<button type="button" id="qr">QR code</button>')}`)}
<main id="stage">${grid}${list}</main>
<script type="application/json" id="cfg">${cfg}</script>
</body></html>`
}

export type Gone =
  | { why: 'expired'; at: number; uploadedAt: number }
  | { why: 'deleted'; at: number }
  | { why: 'unknown' }
  | { why: 'bad_id' }

export function goneText(g: Gone, ttlHours: number): string {
  if (g.why === 'expired') return `This file was available until ${utc(g.at)}. It was uploaded ${utc(g.uploadedAt)}.`
  if (g.why === 'deleted') return `This file was deleted on ${utc(g.at)}.`
  if (g.why === 'bad_id') return 'This address is not a share link. Part of it may be missing.'
  return `There is no file at this address. Files are deleted ${ttlHours} hours after upload, or part of the link may be missing.`
}

export function gonePage(site: Site, g: Gone, ttlHours: number): string {
  const title = g.why === 'expired' ? 'This link has expired' : g.why === 'deleted' ? 'This file was deleted' : 'No file here'
  // Times are printed in UTC and rewritten to the visitor's clock by the script.
  const text = htmlEscape(goneText(g, ttlHours).replace('This file was deleted on', 'It was deleted on')).replace(/\d+ \w+ \d{4},? (?:at )?\d\d:\d\d UTC/g, (when) => {
    const ms = when === utc((g as { at?: number }).at ?? 0) ? (g as { at: number }).at : (g as { uploadedAt?: number }).uploadedAt
    return ms ? `<time data-local datetime="${new Date(ms).toISOString()}">${when}</time>` : when
  })
  return `${head(site, title, ASSETS['view.js'])}
<body class="gone">
<main id="stage"><div class="card"><h1>${title}</h1><p>${text}</p>
<a class="btn primary" href="/">Upload a file</a></div></main>
</body></html>`
}
