// What a share link answers: the page for a person, the bytes for everything
// else, and a plain explanation when the file is gone.

import type { Context, Hono } from 'hono'
import { readConfig } from './config'
import { docUrl, type Bindings, type DocMeta } from './env'
import {
  DEFAULT_DOC_CONTENT_TYPE,
  asciiFilename,
  contentTypeForDownload,
  matchesEtag,
  nonNegative,
  normalizeContentType,
  parseSingleRange,
  returnedRangeBounds,
  rfc5987Value,
  sanitizeFilename,
  shouldServeInline,
} from './http'
import { isValidId } from './id'
import { contentTypeFor, parseImageKey } from './image'
import { isTextKind, kindOf } from './kind'
import { FILE_VARY, PAGE_VARY, wantsHtml, wantsPage } from './negotiate'
import {
  EMBED_BYTES, PREVIEW_PRELUDE, collectionPage, filePage, gonePage, goneText, pageCsp, previewCsp, rawCsp,
  type CollectionItem, type Gone, type SharedFile, type Site,
} from './page'
import { decodeStart } from './textbytes'
import type { Tombstone } from './tombstones'

type C = Context<{ Bindings: Bindings }>

export function siteOf(env: Bindings): Site {
  return { origin: env.PUBLIC_ORIGIN, name: env.SITE_NAME || 'docshare' }
}

export function registerShareRoutes(app: Hono<{ Bindings: Bindings }>) {
  app.get('/d/:id/:filename', serveDoc)
  app.get('/d/:id', serveDoc)
  // Links made before /d/ showed a player itself.
  app.get('/w/:id/:filename', (c) => oldPlayerLink(c, c.req.param('id'), c.req.param('filename')))
  app.get('/w/:id', (c) => oldPlayerLink(c, c.req.param('id')))
  app.get('/i/:filename{[A-Za-z0-9]+\\.(webp|png)}', serveImage)
  app.get('/p/:file{[A-Za-z0-9]+\\.jpg}', servePoster)
  app.get('/c/:id', serveCollection)
}

const html = (c: C, body: string, csp: string, status: 200 | 400 | 404 | 410 = 200) => c.html(body, status, {
  // `private` keeps the page out of shared caches: this URL answers other
  // callers with bytes, and not every cache reads Vary.
  'cache-control': status === 200 ? 'private, no-cache' : 'no-store',
  vary: PAGE_VARY,
  'content-security-policy': csp,
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
})

function oldPlayerLink(c: C, id: string, filename?: string) {
  return c.redirect(`/d/${encodeURIComponent(id)}${filename ? `/${encodeURIComponent(filename)}` : ''}`, 302)
}

async function goneResponse(c: C, id: string, known?: Gone): Promise<Response> {
  let gone = known
  if (!gone) {
    const res = await c.env.LEDGER.get(c.env.LEDGER.idFromName('uploads')).fetch(`https://ledger/internal/gone/${id}`)
    const t = res.status === 200 ? await res.json<Tombstone>() : undefined
    gone = !t ? { why: 'unknown' }
      : t.deletedAt ? { why: 'deleted', at: t.deletedAt }
      : { why: 'expired', at: t.expiresAt, uploadedAt: t.uploadedAt }
  }
  const status = gone.why === 'bad_id' ? 400 : gone.why === 'unknown' ? 404 : 410
  const { ttlHours } = readConfig(c.env)
  if (wantsHtml(c.req.raw.headers)) {
    return html(c, gonePage(siteOf(c.env), gone, ttlHours), pageCsp(c.env.PUBLIC_ORIGIN, 'none'), status)
  }
  const error = gone.why === 'unknown' ? 'not_found' : gone.why
  const hint = goneText(gone, ttlHours)
  c.header('cache-control', 'no-store')
  c.header('vary', PAGE_VARY)
  if (gone.why === 'bad_id' || (c.req.header('accept') || '').includes('application/json')) {
    return c.json({ error, hint, ...('at' in gone ? { at: gone.at } : {}) }, status)
  }
  return c.text(`${error}\n${hint}\n`, status)
}

type Fetched = { obj: R2ObjectBody | null } | { unsatisfiable: true }

function getDoc(c: C, key: string, range?: R2GetOptions['range']): Promise<Fetched> {
  return (range ? c.env.BUCKET.get(key, { range }) : c.env.BUCKET.get(key))
    .then((obj) => ({ obj }))
    .catch((e: Error) => {
      if (range && /range|10039/i.test(e.message)) return { unsatisfiable: true as const }
      throw e
    })
}

const drop = (fetched: Promise<Fetched> | undefined) =>
  fetched?.then((f) => 'obj' in f ? f.obj?.body?.cancel?.() : undefined).catch(() => undefined)

async function serveDoc(c: C) {
  const id = c.req.param('id') ?? ''
  if (!isValidId(id)) return goneResponse(c, id, { why: 'bad_id' })

  const headers = c.req.raw.headers
  const known = headers.get('if-none-match')
  const raw = c.req.query('raw') != null
  const dl = c.req.query('dl') != null
  const preview = !raw && !dl && c.req.query('preview') != null
  const range = parseSingleRange(c.req.header('range') ?? '') as R2GetOptions['range'] | undefined
  const bytesOnly = raw || dl || preview

  // The object key needs only the id, so the bytes are requested together with
  // the metadata. The name in the URL says which bytes: all of them, or the
  // first part of a text file for the page.
  const guess = kindOf(c.req.param('filename') ?? '', '')
  const guessPage = !bytesOnly && wantsPage(headers, guess)
  const start = { offset: 0, length: EMBED_BYTES }
  let doc = !guessPage ? getDoc(c, `doc/${id}`, range) : isTextKind(guess) ? getDoc(c, `doc/${id}`, start) : undefined
  doc?.catch(() => undefined) // reported below, once the metadata is in

  const metaObj = await c.env.BUCKET.get(`meta/${id}.json`)
  if (!metaObj) { drop(doc); return goneResponse(c, id) }
  const meta = await metaObj.json<DocMeta>()
  const expiresAt = nonNegative(meta.expiresAt)
  if (meta.finalized === false) { drop(doc); return goneResponse(c, id, { why: 'unknown' }) }
  if (expiresAt && expiresAt <= Date.now()) {
    drop(doc)
    return goneResponse(c, id, { why: 'expired', at: expiresAt, uploadedAt: nonNegative(meta.uploadedAt) })
  }
  const filename = sanitizeFilename(meta.filename || id)
  let contentType = contentTypeForDownload(filename, normalizeContentType(meta.contentType || DEFAULT_DOC_CONTENT_TYPE))
  if (meta.collection && !bytesOnly && wantsHtml(headers)) { drop(doc); return c.redirect(`/c/${id}`, 302) }
  let kind = kindOf(filename, contentType)
  const page = !bytesOnly && wantsPage(headers, kind)
  const path = `/d/${id}/${encodeURIComponent(filename)}`
  const origin = c.env.PUBLIC_ORIGIN

  if (page) {
    const embed = isTextKind(kind)
    if (!embed || !guessPage || !isTextKind(guess)) { drop(doc); doc = embed ? getDoc(c, `doc/${id}`, start) : undefined }
    let embedded
    if (doc) {
      const got = await doc
      if ('unsatisfiable' in got || !got.obj) return goneResponse(c, id)
      const bytes = new Uint8Array(await got.obj.arrayBuffer())
      const complete = bytes.byteLength >= got.obj.size
      const text = decodeStart(bytes, complete)
      // The name says text, the bytes do not: show it as a file to download.
      if (text === undefined) kind = 'file'
      else embedded = { text, complete }
    }
    const file: SharedFile = {
      id, filename, contentType, kind, path, expiresAt,
      size: nonNegative(meta.size), uploadedAt: nonNegative(meta.uploadedAt),
      width: meta.width, height: meta.height, duration: meta.duration, poster: meta.poster,
    }
    return html(c, filePage(siteOf(c.env), file, embedded), pageCsp(origin, kind))
  }

  if (guessPage) { drop(doc); doc = getDoc(c, `doc/${id}`, range) }

  if (preview && kind === 'html') {
    // Only as the frame inside its page: opened as a tab it would pass for a
    // page of this site.
    if (headers.get('sec-fetch-dest') !== 'iframe') {
      drop(doc)
      c.header('cache-control', 'no-store')
      return c.redirect(path, 302)
    }
    const got = await doc!
    if ('unsatisfiable' in got || !got.obj) return goneResponse(c, id)
    const { readable, writable } = new TransformStream()
    const body = got.obj.body
    c.executionCtx.waitUntil((async () => {
      const writer = writable.getWriter()
      await writer.write(new TextEncoder().encode(PREVIEW_PRELUDE))
      writer.releaseLock()
      await body.pipeTo(writable)
    })().catch(() => undefined)) // the reader closed the tab
    return new Response(readable, {
      headers: {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': previewCsp(origin),
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
      },
    })
  }

  // Raw text is always text/plain, so a mislabelled .html or .svg upload can
  // never run as active content.
  const rawText = raw && isTextKind(kind)
  if (rawText) contentType = 'text/plain; charset=utf-8'
  const inline = !dl && (shouldServeInline(contentType) || rawText)
  const got = await doc!
  if ('obj' in got && !got.obj) return goneResponse(c, id)
  return bytesResponse(origin, got, {
    contentType,
    ranged: !!range,
    known,
    size: nonNegative(meta.size),
    disposition: `${inline ? 'inline' : 'attachment'}; filename="${asciiFilename(filename)}"; filename*=UTF-8''${rfc5987Value(filename)}`,
    // Only the bare link has two answers; ?raw=1 and ?dl=1 are always the file.
    vary: bytesOnly ? undefined : FILE_VARY,
  })
}

function bytesResponse(
  origin: string,
  got: Fetched,
  o: { contentType: string; ranged: boolean; known: string | null; size: number; disposition?: string; vary?: string },
): Response {
  const headers = new Headers({
    'content-type': o.contentType,
    'x-content-type-options': 'nosniff',
    'cache-control': 'private, no-cache',
    'access-control-allow-origin': '*', // any tool may fetch the raw bytes
    'content-security-policy': rawCsp(origin, o.contentType),
    'accept-ranges': 'bytes',
  })
  if (o.disposition) headers.set('content-disposition', o.disposition)
  if (o.vary) headers.set('vary', o.vary)
  if ('unsatisfiable' in got) {
    headers.set('content-range', `bytes */${o.size}`)
    return new Response(null, { status: 416, headers })
  }
  const obj = got.obj!
  if (obj.httpEtag) headers.set('etag', obj.httpEtag)
  // A reader that has these bytes keeps them, also when it asks for a range: without this a video
  // opened twice came over its line twice.
  if (obj.httpEtag && matchesEtag(o.known, obj.httpEtag)) {
    obj.body?.cancel().catch(() => undefined)
    headers.delete('content-type')
    return new Response(null, { status: 304, headers })
  }
  if (o.ranged && obj.range) {
    const total = obj.size
    const { start, length } = returnedRangeBounds(obj.range, total)
    if (length <= 0 || start >= total) {
      headers.set('content-range', `bytes */${total}`)
      return new Response(null, { status: 416, headers })
    }
    headers.set('content-range', `bytes ${start}-${start + length - 1}/${total}`)
    headers.set('content-length', String(length))
    return new Response(obj.body, { status: 206, headers })
  }
  headers.set('content-length', String(obj.size))
  return new Response(obj.body, { headers })
}

async function serveImage(c: C) {
  const filename = c.req.param('filename') ?? ''
  const parsed = parseImageKey(`img/${filename}`)
  if (!parsed) return goneResponse(c, '', { why: 'bad_id' })
  const { ttlMs } = readConfig(c.env)
  const bytesOnly = c.req.query('raw') != null || c.req.query('dl') != null
  const page = !bytesOnly && wantsPage(c.req.raw.headers, 'image')
  const range = page ? undefined : parseSingleRange(c.req.header('range') ?? '') as R2GetOptions['range'] | undefined
  const key = `img/${filename}`
  const got: Fetched = page ? { obj: await c.env.BUCKET.head(key) as R2ObjectBody | null } : await getDoc(c, key, range)
  const contentType = contentTypeFor(parsed.format)
  if ('obj' in got) {
    if (!got.obj) return goneResponse(c, parsed.id)
    const uploadedAt = Number(got.obj.customMetadata?.uploadedAt) || got.obj.uploaded.getTime()
    const expiresAt = uploadedAt ? uploadedAt + ttlMs : 0
    if (expiresAt && expiresAt <= Date.now()) {
      drop(Promise.resolve(got))
      return goneResponse(c, parsed.id, { why: 'expired', at: expiresAt, uploadedAt })
    }
    if (page) {
      return html(c, filePage(siteOf(c.env), {
        id: parsed.id, filename, contentType, kind: 'image', path: `/i/${filename}`,
        size: got.obj.size, uploadedAt, expiresAt,
      }), pageCsp(c.env.PUBLIC_ORIGIN, 'image'))
    }
  }
  return bytesResponse(c.env.PUBLIC_ORIGIN, got, {
    contentType,
    ranged: !!range,
    known: c.req.raw.headers.get('if-none-match'),
    size: 0,
    disposition: c.req.query('dl') != null ? `attachment; filename="${filename}"` : undefined,
    vary: bytesOnly ? undefined : FILE_VARY,
  })
}

async function servePoster(c: C) {
  const id = (c.req.param('file') ?? '').replace(/\.jpg$/, '')
  if (!isValidId(id)) return c.notFound()
  const meta = await (await c.env.BUCKET.get(`meta/${id}.json`))?.json<DocMeta>()
  if (!meta?.finalized || !meta.poster || nonNegative(meta.expiresAt) <= Date.now()) return c.notFound()
  const obj = await c.env.BUCKET.get(`poster/${id}.jpg`)
  if (!obj) return c.notFound()
  return bytesResponse(c.env.PUBLIC_ORIGIN, { obj }, {
    contentType: 'image/jpeg', ranged: false, known: c.req.raw.headers.get('if-none-match'), size: obj.size,
  })
}

// One link for several uploads. The manifest names them; each file keeps its
// own link, lifetime and delete.
type Manifest = { files: Array<{ id: string; filename: string; size: number; contentType: string; url: string }> }

async function serveCollection(c: C) {
  const id = c.req.param('id') ?? ''
  if (!isValidId(id)) return goneResponse(c, id, { why: 'bad_id' })
  const metaObj = await c.env.BUCKET.get(`meta/${id}.json`)
  if (!metaObj) return goneResponse(c, id)
  const meta = await metaObj.json<DocMeta>()
  const expiresAt = nonNegative(meta.expiresAt)
  if (!meta.collection) return c.redirect(docUrl('', id, sanitizeFilename(meta.filename || id)), 302)
  if (expiresAt && expiresAt <= Date.now()) {
    return goneResponse(c, id, { why: 'expired', at: expiresAt, uploadedAt: nonNegative(meta.uploadedAt) })
  }
  const doc = await c.env.BUCKET.get(`doc/${id}`)
  if (!doc) return goneResponse(c, id)
  const manifest = await doc.json<Manifest>()
  if (c.req.query('raw') != null || !wantsHtml(c.req.raw.headers)) {
    c.header('cache-control', 'private, no-cache')
    c.header('vary', PAGE_VARY)
    c.header('access-control-allow-origin', '*')
    return c.json({ ...manifest, expiresAt })
  }
  const items: CollectionItem[] = manifest.files.map((f) => ({
    ...f, path: new URL(f.url).pathname, kind: kindOf(f.filename, f.contentType),
  }))
  return html(c, collectionPage(siteOf(c.env), { id, items, expiresAt }), pageCsp(c.env.PUBLIC_ORIGIN, 'collection'))
}
