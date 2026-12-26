import { Hono } from 'hono'
import type { Context, MiddlewareHandler } from 'hono'
import { cors } from 'hono/cors'
import indexHtml from '../public/index.html'
import { ASSETS } from './generated'
import llmsTxt from '../public/llms.txt'
import ogPng from '../public/og.png'
import ogSvg from '../public/og.svg'
import icon192 from '../public/icon-192.png'
import icon512 from '../public/icon-512.png'
import { readConfig } from './config'
import { COLLECTION_TYPE, docUrl, type Bindings, type DocMeta } from './env'
import { durableCounters, pruneCounters, type CounterStore } from './ledger'
import {
  DEFAULT_DOC_CONTENT_TYPE,
  clientIp,
  isForbiddenCrossOrigin,
  nonNegative,
  sanitizeFilename,
} from './http'
import { generateId, isValidId } from './id'
import {
  IMAGE_FORMATS,
  type ImageFormat,
  bytesMatchFormat,
  contentTypeFor,
  formatFromContentType,
  imageKey,
  parseImageKey,
} from './image'
import { runOcr } from './ocr'
import { OWNER_TOKEN_HEADER, ownerTagFrom, ownsItem } from './owner'
import { copyR2Object, presignPutUrl } from './presign'
import {
  checkAdminKey,
  checkAndChargeDaily,
  chargeDailyTag,
  checkDaily,
  dailyResetAt,
  hashIp,
  readDailyUsage,
  refundChargedDaily,
  refundDaily,
  refundsCallerToday,
} from './ratelimit'
import { type RoomCandidate, type RoomNeed, computeNeed, isBlocked, planRoom } from './room'
import { registerShareRoutes, siteOf } from './share'
import { pruneTombstones, recall, rememberDelete, rememberUpload } from './tombstones'
import { addStorageUsed, getStorageUsed, reconcileStorage, withinStorageCap } from './storage'

// Hard ceiling on the simple PUT /upload/:filename route. CF Workers cap the
// request body at 100MB on Free/Pro. For files larger than this, clients must
// use the 3-step presigned flow (/api/doc/presign → PUT to R2 → /finalize).
const SIMPLE_UPLOAD_MAX = 100 * 1024 * 1024
// What the owner can upload at most, with "force": R2's limit for a single PUT.
const FORCED_DOC_MAX = 5_000_000_000

// Every part but the last has this size (an R2 rule). 16 MB is a few seconds on
// a home line, which is what one retry costs, and keeps 5 GB under 300 parts.
const PART_BYTES = 16 * 1024 * 1024

// The upload page brings its styles along; its script comes from the built files. The player for videos in the list
// comes from esm.sh, the colours for code from cdnjs.
const APP_CSP = [
  "default-src 'none'",
  "script-src 'self' 'wasm-unsafe-eval' https://esm.sh https://cdnjs.cloudflare.com",
  "style-src 'self' 'unsafe-inline' https://cdnjs.cloudflare.com",
  "img-src 'self' data: blob:",
  "media-src 'self' blob:",
  "font-src 'self' data:",
  "connect-src 'self' https://esm.sh https://*.r2.cloudflarestorage.com",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ')

// True when the request carries the owner's admin password, granting a bypass
// of the per-IP daily upload cap. A blank/unset ADMIN_KEY means no bypass.
// Passwords are compared in constant time and wrong attempts are counted per
// address; after 10 wrong ones in 10 minutes that address gets 429 for 10
// minutes (see checkAdminKey).
type AdminState = { admin: boolean; locked?: number }

async function adminStatus(c: Context<{ Bindings: Bindings }>): Promise<AdminState> {
  const result = await checkAdminKey(
    c.env.QUOTA,
    clientIp(c.req.raw),
    c.req.header('x-admin-key'),
    c.env.ADMIN_KEY,
  )
  if (result.status === 'locked') return { admin: false, locked: result.retryAfter }
  return { admin: result.status === 'ok' }
}

function adminLockedBody(retryAfter: number) {
  return {
    error: 'admin_locked',
    retryAfter,
    hint: `Too many wrong admin passwords from this address. Wait ${retryAfter} seconds and retry.`,
  }
}

function adminLockedJson(c: Context<{ Bindings: Bindings }>, retryAfter: number) {
  c.header('retry-after', String(retryAfter))
  return c.json(adminLockedBody(retryAfter), 429)
}

const app = new Hono<{ Bindings: Bindings }>()

// Wildcard CORS is right for the endpoints that are pure capability-by-id or
// pure upload — third-party browser tools are welcome to use them.
app.use('/api/*', cors())

// ...but /api/mine and /api/delete act on the caller's ambient identity (IP,
// and now the owner token), which means a wildcard ACAO let any page the user
// visited enumerate their uploads and then delete them — no id needed, and no
// preflight, since both are CORS-"simple" requests. Requests carrying a browser
// Origin must now come from the app itself. curl/agents send no Origin and are
// unaffected, so the documented CLI surface still works.
const sameOriginOnly: MiddlewareHandler<{ Bindings: Bindings }> = async (c, next) => {
  if (isForbiddenCrossOrigin(c.req.header('origin'), c.env.PUBLIC_ORIGIN)) {
    return c.json({ error: 'forbidden_origin' }, 403)
  }
  await next()
}
app.use('/api/mine', sameOriginOnly)
app.use('/api/delete', sameOriginOnly)
app.use('/api/make-room', sameOriginOnly)
// Starting an upload, making a collection or reading text spend this
// service's quota and third-party budget, so a page the user visits must not
// trigger them either. curl, the CLI and agents send no Origin and pass.
app.use('/upload/*', sameOriginOnly)
app.use('/api/upload', sameOriginOnly)
app.use('/api/doc/presign', sameOriginOnly)
app.use('/api/doc/multipart', sameOriginOnly)
app.use('/api/collection', sameOriginOnly)
app.use('/api/ocr/*', sameOriginOnly)

// ---- Agent-facing errors: a stable `error` code, the numbers behind it, and
// the next step in `hint`, so a model can recover without reading the docs.
const ROOM_HINT =
  'Free space by deleting your own uploads (POST /api/delete {"id"}, or DELETE on the share URL), ' +
  'or retry with "makeRoom": true in the JSON body / an `x-make-room: 1` header to delete your oldest ' +
  'uploads automatically (preview with POST /api/make-room {"bytes", "dryRun": true}). ' +
  'Only uploads sent with the same x-owner-token header can be deleted this way.'

function quotaErrorBody(q: { reason: 'daily_count' | 'daily_bytes'; limit: number; used: number }) {
  const what = q.reason === 'daily_count' ? 'upload count' : 'byte'
  return {
    error: q.reason,
    limit: q.limit,
    used: q.used,
    resetsAt: dailyResetAt(),
    hint: `Daily per-IP ${what} cap reached. ${ROOM_HINT} Otherwise wait until resetsAt.`,
  }
}

async function storageFullBody(kv: CounterStore, cap: number) {
  return {
    error: 'storage_full' as const,
    used: await getStorageUsed(kv),
    cap,
    hint: `The service-wide storage cap is reached. ${ROOM_HINT} Otherwise retry later; every upload expires within 24 h.`,
  }
}

const RATE_LIMIT_RETRY_SECONDS = 60
function rateLimitedJson(c: Context<{ Bindings: Bindings }>) {
  c.header('retry-after', String(RATE_LIMIT_RETRY_SECONDS))
  return c.json({
    error: 'rate_limited',
    retryAfter: RATE_LIMIT_RETRY_SECONDS,
    hint: 'Burst limit hit. Wait retryAfter seconds, then retry the same request.',
  }, 429)
}

// Plain-text form of an error body for PUT /upload, whose success response is
// a bare URL: the code first (unchanged from before), then the hint.
function errorText(body: { error: string; hint?: string; limit?: number }): string {
  const limit = body.limit !== undefined ? ` (limit ${body.limit})` : ''
  return `${body.error}${limit}\n${body.hint ? `hint: ${body.hint}\n` : ''}`
}

function wantsMakeRoom(c: Context<{ Bindings: Bindings }>, bodyFlag?: unknown): boolean {
  return bodyFlag === true || c.req.header('x-make-room') === '1'
}

app.get('/', (c) => {
  c.header('cache-control', 'no-cache')
  c.header('content-security-policy', APP_CSP)
  c.header('x-content-type-options', 'nosniff')
  c.header('referrer-policy', 'no-referrer')
  return c.html(indexHtml.replace('{{js}}', ASSETS['app.js']))
})

// llms.txt — see https://llmstxt.org/ — gives LLMs/agents a curated overview
// of the API so they can use docshare correctly without scraping the UI.
app.get('/llms.txt', (c) => {
  c.header('content-type', 'text/plain; charset=utf-8')
  c.header('cache-control', 'public, max-age=3600')
  return c.body(llmsTxt)
})

// Open Graph card image — Discord/Telegram/Slack fetch and cache this when
// docs.safzan.dev is pasted into a chat.
app.get('/og.svg', (c) => {
  c.header('content-type', 'image/svg+xml; charset=utf-8')
  c.header('cache-control', 'public, max-age=86400, immutable')
  return c.body(ogSvg)
})

app.get('/og.png', (c) => {
  return new Response(ogPng, {
    headers: {
      'content-type': 'image/png',
      'cache-control': 'public, max-age=86400, immutable',
    },
  })
})

// ---- PWA: manifest, icons, and a minimal service worker (installable + an
// Android/desktop share target that drops shared text/links into a snippet). ----
const pngHeaders = { 'content-type': 'image/png', 'cache-control': 'public, max-age=86400, immutable' }
app.get('/icon-192.png', () => new Response(icon192, { headers: pngHeaders }))
app.get('/icon-512.png', () => new Response(icon512, { headers: pngHeaders }))

app.get('/manifest.webmanifest', (c) => {
  c.header('content-type', 'application/manifest+json; charset=utf-8')
  c.header('cache-control', 'public, max-age=3600')
  return c.body(JSON.stringify({
    name: siteOf(c.env).name, short_name: siteOf(c.env).name,
    description: 'Share a file with a link that lasts a day.',
    start_url: '/', scope: '/', display: 'standalone',
    background_color: '#151618', theme_color: '#151618',
    icons: [
      { src: '/icon-192.png', sizes: '192x192', type: 'image/png', purpose: 'any maskable' },
      { src: '/icon-512.png', sizes: '512x512', type: 'image/png', purpose: 'any maskable' },
    ],
    // GET share target: shared text/links land as ?text/?url and become a
    // snippet upload on load. (File sharing would need a POST + SW handler.)
    share_target: { action: '/', method: 'GET', params: { title: 'title', text: 'text', url: 'url' } },
  }))
})

app.get('/sw.js', (c) => {
  c.header('content-type', 'application/javascript; charset=utf-8')
  c.header('cache-control', 'no-cache')
  // No caching (this is a 24h-ephemeral tool — stale shells would be worse than
  // a network round-trip). The empty fetch handler just satisfies the install
  // criteria so the browser offers "Install app".
  return c.body(
    "self.addEventListener('install',e=>self.skipWaiting());" +
    "self.addEventListener('activate',e=>self.clients.claim());" +
    "self.addEventListener('fetch',()=>{});"
  )
})

// One-shot upload for files <= 100MB. Body is the raw file bytes; the response
// body is the download URL as plain text — designed to be the dumbest possible
// curl call:
//   curl -T myfile.pdf https://docs.safzan.dev/upload/myfile.pdf
// For files >100MB use the /api/doc/presign → PUT → /api/doc/finalize flow
// (the Worker request body is hard-capped at 100MB on Free/Pro plans).
app.put('/upload/:filename', async (c) => {
  const ip = clientIp(c.req.raw)
  const burst = await c.env.DOC_LIMITER.limit({ key: ip })
  if (!burst.success) {
    c.header('retry-after', String(RATE_LIMIT_RETRY_SECONDS))
    return c.text(`rate_limited\nhint: wait ${RATE_LIMIT_RETRY_SECONDS}s and retry\n`, 429)
  }

  const adminCheck = await adminStatus(c)
  if (adminCheck.locked !== undefined) {
    c.header('retry-after', String(adminCheck.locked))
    return c.text(errorText(adminLockedBody(adminCheck.locked)), 429)
  }
  const admin = adminCheck.admin

  const cfg = readConfig(c.env)
  const filenameRaw = c.req.param('filename') ?? 'file'
  let filename: string
  try { filename = sanitizeFilename(decodeURIComponent(filenameRaw)) }
  catch { filename = sanitizeFilename(filenameRaw) }
  const contentType = c.req.header('content-type') || 'application/octet-stream'

  const declared = Number(c.req.header('content-length') ?? '0')
  if (!Number.isFinite(declared) || declared <= 0) {
    return c.text('content-length header required\n', 411)
  }
  if (declared > SIMPLE_UPLOAD_MAX) {
    return c.text(`too_large: simple upload route caps at ${SIMPLE_UPLOAD_MAX} bytes. Use POST /api/doc/presign for files up to ${cfg.maxDocBytes} bytes.\n`, 413)
  }

  const charged = !admin
  const callerOwnerTag = await ownerTagFrom(c.req.header(OWNER_TOKEN_HEADER))
  const evicted = wantsMakeRoom(c)
    ? (await makeRoom(c.env, ip, callerOwnerTag, declared, charged, false)).deleted
    : []
  if (evicted.length) c.header('x-docshare-evicted', evicted.map((e) => e.id).join(','))

  if (!(await withinStorageCap(c.env.QUOTA, declared, cfg.maxTotalBytes))) {
    return c.text(errorText(await storageFullBody(c.env.QUOTA, cfg.maxTotalBytes)), 507)
  }

  let id = ''
  let storageCharged = 0
  const buf = await c.req.arrayBuffer()
  if (buf.byteLength === 0) {
    return c.text('empty\n', 400)
  }
  if (buf.byteLength > Math.min(SIMPLE_UPLOAD_MAX, admin ? cfg.maxAdminDocBytes : cfg.maxDocBytes)) {
    return c.text('too_large\n', 413)
  }
  if (!(await withinStorageCap(c.env.QUOTA, buf.byteLength, cfg.maxTotalBytes))) {
    return c.text(errorText(await storageFullBody(c.env.QUOTA, cfg.maxTotalBytes)), 507)
  }
  if (charged) {
    const quota = await checkAndChargeDaily(c.env.QUOTA, ip, buf.byteLength, cfg.dailyCount, cfg.dailyBytes)
    if (!quota.ok) return c.text(errorText(quotaErrorBody(quota)), 429)
  }
  const refund = async () => { if (charged) await refundChargedDaily(c.env.QUOTA, ip, buf.byteLength) }

  id = generateId(16)
  if (await c.env.BUCKET.head(`doc/${id}`)) id = generateId(16)

  const uploadedAt = Date.now()
  const expiresAt = uploadedAt + cfg.ttlMs

  try {
    await c.env.BUCKET.put(`doc/${id}`, buf, {
      httpMetadata: { contentType },
    })
    const meta: DocMeta = {
      filename,
      contentType,
      size: buf.byteLength,
      chargedSize: charged ? buf.byteLength : 0,
      uploadedAt,
      expiresAt,
      finalized: true,
      uploaderTag: await hashIp(ip),
      ownerTag: callerOwnerTag,
    }
    await c.env.BUCKET.put(`meta/${id}.json`, JSON.stringify(meta), {
      httpMetadata: { contentType: 'application/json' },
    })
    await addStorageUsed(c.env.QUOTA, buf.byteLength)
    storageCharged = buf.byteLength
    await rememberUpload(c.env.GONE, id, uploadedAt, expiresAt)
  } catch (e) {
    await refund()
    if (storageCharged > 0) await addStorageUsed(c.env.QUOTA, -storageCharged)
    if (id) {
      await c.env.BUCKET.delete(`doc/${id}`)
      await c.env.BUCKET.delete(`meta/${id}.json`)
    }
    throw e
  }

  const url = docUrl(c.env.PUBLIC_ORIGIN, id, filename)
  // Agents that ask for JSON get the id (for delete) and expiry alongside the
  // URL; the default stays a bare URL so `curl -T` output is directly usable.
  if ((c.req.header('accept') || '').includes('application/json')) {
    return c.json({
      id, url, rawUrl: `${url}?raw=1`, filename, size: buf.byteLength, uploadedAt, expiresAt,
      ...(evicted.length ? { evicted } : {}),
    })
  }
  c.header('content-type', 'text/plain; charset=utf-8')
  return c.body(url + '\n')
})

// ----------------------------------------------------------------------------
// IMAGES — converted to WebP in the browser, posted through the Worker.
// (Identical to seeshare. Small payloads, so streaming through is fine.)
// ----------------------------------------------------------------------------
app.post('/api/upload', async (c) => {
  const ip = clientIp(c.req.raw)
  const { success } = await c.env.UPLOAD_LIMITER.limit({ key: ip })
  if (!success) return rateLimitedJson(c)

  const adminCheck = await adminStatus(c)
  if (adminCheck.locked !== undefined) return adminLockedJson(c, adminCheck.locked)
  const cfg = readConfig(c.env)
  const max = cfg.maxUploadBytes
  const admin = adminCheck.admin
  const declared = Number(c.req.header('content-length') ?? '0')
  if (declared && declared > max && !admin) return c.json({ error: 'too_large', max }, 413)

  const format = formatFromContentType(c.req.header('content-type'))
  if (!format) return c.json({ error: 'unsupported_format', supported: IMAGE_FORMATS }, 415)

  const buf = await c.req.arrayBuffer()
  if (buf.byteLength === 0) return c.json({ error: 'empty' }, 400)
  if (buf.byteLength > max && !admin) return c.json({ error: 'too_large', max }, 413)
  // The stored extension follows the bytes, not the declared type, so a false
  // content-type can't plant mislabelled content under a trusted extension.
  if (!bytesMatchFormat(buf, format)) {
    return c.json({ error: 'format_mismatch', declared: format }, 415)
  }

  if (!(await withinStorageCap(c.env.QUOTA, buf.byteLength, cfg.maxTotalBytes))) {
    return c.json(await storageFullBody(c.env.QUOTA, cfg.maxTotalBytes), 507)
  }

  // Ids are bare (no extension) for clients, so uniqueness has to hold across
  // every format — an `X.png` colliding with an existing `X.webp` would make
  // /api/info, /api/delete and /api/ocr resolve to the wrong object.
  let id = generateId(8)
  for (let attempt = 0; attempt < 3 && await findImage(c.env.BUCKET, id); attempt++) {
    id = generateId(8)
  }
  if (await findImage(c.env.BUCKET, id)) return c.json({ error: 'id_collision' }, 503)

  const key = imageKey(id, format)
  const uploadedAt = Date.now()
  let storageCharged = 0
  const ownerTag = await ownerTagFrom(c.req.header(OWNER_TOKEN_HEADER))
  try {
    const customMetadata: Record<string, string> = {
      uploadedAt: uploadedAt.toString(),
      uploaderTag: await hashIp(ip),
    }
    if (ownerTag) customMetadata.ownerTag = ownerTag
    await c.env.BUCKET.put(key, buf, {
      httpMetadata: { contentType: contentTypeFor(format) },
      customMetadata,
    })
    await addStorageUsed(c.env.QUOTA, buf.byteLength)
    storageCharged = buf.byteLength
    await rememberUpload(c.env.GONE, id, uploadedAt, uploadedAt + cfg.ttlMs)
  } catch (e) {
    if (storageCharged > 0) await addStorageUsed(c.env.QUOTA, -storageCharged)
    await c.env.BUCKET.delete(key)
    throw e
  }

  const expiresAt = uploadedAt + cfg.ttlMs
  const url = `${c.env.PUBLIC_ORIGIN}/i/${id}.${format}`

  return c.json({ id, url, format, uploadedAt, expiresAt, size: buf.byteLength })
})

// Resolve a bare id to whichever image object actually exists. Clients only
// ever hold bare ids, so every bare-id endpoint must go through this — probing
// a single extension silently misses uploads in the other format.
async function findImage(
  bucket: R2Bucket,
  id: string,
): Promise<{ key: string; format: ImageFormat; head: R2Object } | undefined> {
  for (const format of IMAGE_FORMATS) {
    const key = imageKey(id, format)
    const head = await bucket.head(key)
    if (head) return { key, format, head }
  }
  return undefined
}

app.post('/api/ocr/:id', async (c) => {
  const id = c.req.param('id')
  if (!isValidId(id)) return c.json({ error: 'bad_id' }, 400)
  if (!c.env.GEMINI_API_KEY) return c.json({ error: 'ocr_disabled' }, 503)

  // Rate-limit before any work, including the cache lookup. OCR spends a
  // third-party API budget on an object anyone holding the id can name, so the
  // limiter is the only thing bounding that spend.
  const ip = clientIp(c.req.raw)
  const { success } = await c.env.OCR_LIMITER.limit({ key: ip })
  if (!success) return rateLimitedJson(c)

  const found = await findImage(c.env.BUCKET, id)
  if (!found) return c.json({ error: 'not_found' }, 404)
  if (imageEnded(c.env, found.head)) return c.json({ error: 'expired' }, 410)

  const fromCache = async () => {
    const cached = await c.env.BUCKET.get(`img/${id}.ocr.json`)
    return cached ? c.json({ ...await cached.json<OcrText>(), cached: true }) : undefined
  }
  const known = await fromCache()
  if (known) return known

  // Gemini works outside the ledger's queue, but the ledger lets one request at a
  // time read a picture (POST) and keeps the text (PUT) or gets none (DELETE).
  const ledger = (method: string, body?: string) =>
    c.env.LEDGER.get(c.env.LEDGER.idFromName('uploads')).fetch(new Request(`https://ledger/internal/ocr/${id}`, { method, body }))
  const read = async () => {
    await ledger('POST')
    let payload: OcrText | undefined
    try {
      // Whoever read it before us has left the text there.
      const justRead = await fromCache()
      if (justRead) return justRead
      const image = await c.env.BUCKET.get(found.key)
      if (!image) return c.json({ error: 'not_found' }, 404)
      const model = c.env.GEMINI_MODEL || 'gemini-3.1-flash-lite'
      const text = await runOcr(await image.arrayBuffer(), contentTypeFor(found.format), c.env.GEMINI_API_KEY, model)
      payload = { text, ranAt: Date.now(), model }
    } catch (e) {
      // The upstream message can carry request details; log it, return a bare
      // failure so provider internals don't reach the client.
      console.error('ocr_failed', (e as Error).message)
      return c.json({ error: 'ocr_failed' }, 502)
    } finally {
      if (!payload) await ledger('DELETE')
    }
    const kept = await ledger('PUT', JSON.stringify(payload))
    return kept.status === 404 ? c.json({ error: 'not_found' }, 404) : c.json({ ...payload, cached: false })
  }
  const answer = read()
  // Others may be waiting for this text, also when this person has gone.
  c.executionCtx.waitUntil(answer)
  return answer
})

type OcrText = { text: string; ranAt: number; model: string }

const imageEnded = (env: Bindings, head: R2Object) =>
  (Number(head.customMetadata?.uploadedAt) || head.uploaded.getTime()) + readConfig(env).ttlMs <= Date.now()

// ----------------------------------------------------------------------------
// DOCS — any non-image file. Uploaded straight to R2 via a presigned PUT URL
// so the bytes never pass through the Worker. Served back as a forced
// download so an LLM/agent can fetch the raw file.
// ----------------------------------------------------------------------------

// Step 1: reserve an id without charging daily quota, then hand out a way to
// send the bytes. Two ways exist:
//   presign    one PUT straight to R2. Content-Length is signed, so it must
//              contain exactly the declared number of bytes.
//   multipart  parts of PART_BYTES through this Worker. A dropped connection
//              costs one part instead of the whole file, and a client that
//              keeps the part etags can continue later.
app.post('/api/doc/presign', (c) => beginUpload(c, false))
app.post('/api/doc/multipart', (c) => beginUpload(c, true))

const tooLargeBody = (max: number) =>
  ({ error: 'too_large', max, hint: `Files over ${max} bytes are refused; split or compress the file.` })

const idList = (value: unknown) => Array.isArray(value) ? value.map(String) : undefined

async function beginUpload(c: Context<{ Bindings: Bindings }>, multipart: boolean) {
  const ip = clientIp(c.req.raw)
  const { success } = await c.env.DOC_LIMITER.limit({ key: ip })
  if (!success) return rateLimitedJson(c)

  const adminCheck = await adminStatus(c)
  if (adminCheck.locked !== undefined) return adminLockedJson(c, adminCheck.locked)
  const admin = adminCheck.admin

  const cfg = readConfig(c.env)

  let body: { filename?: unknown; size?: unknown; contentType?: unknown; makeRoom?: unknown; keep?: unknown; evict?: unknown; force?: unknown }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'bad_request' }, 400)
  }

  const filename = sanitizeFilename(String(body.filename ?? 'file'))
  const size = Number(body.size ?? 0)
  const contentType = String(body.contentType ?? 'application/octet-stream')
  if (contentType.length > 256) return c.json({ error: 'bad_content_type' }, 400)

  // Explicit owner-only override; retain R2 single-PUT and global storage limits.
  const force = body.force === true
  if (force && !admin) {
    return c.json({ error: 'admin_required', hint: '--force requires a valid admin key.' }, 403)
  }
  const maxDoc = force ? FORCED_DOC_MAX : admin ? cfg.maxAdminDocBytes : cfg.maxDocBytes
  if (!Number.isSafeInteger(size) || size <= 0) {
    return c.json({ error: 'bad_size', hint: 'Send the exact file size in bytes as a positive number.' }, 400)
  }
  if (size > maxDoc) return c.json(tooLargeBody(maxDoc), 413)

  const charged = !admin
  const ownerTag = await ownerTagFrom(c.req.header(OWNER_TOKEN_HEADER))
  const evicted = wantsMakeRoom(c, body.makeRoom)
    ? (await makeRoom(c.env, ip, ownerTag, size, charged, false, idList(body.keep), idList(body.evict))).deleted
    : []

  // Global storage cap. The bytes are charged to the counter at /finalize with
  // the real object size; here we only reject if the declared size wouldn't fit.
  if (!(await withinStorageCap(c.env.QUOTA, size, cfg.maxTotalBytes))) {
    return c.json(await storageFullBody(c.env.QUOTA, cfg.maxTotalBytes), 507)
  }

  let id = generateId(16)
  if (await c.env.BUCKET.head(`doc/${id}`)) id = generateId(16)

  const uploadedAt = Date.now()
  const expiresAt = uploadedAt + cfg.ttlMs

  let putUrl: string | undefined
  if (!multipart) {
    try {
      putUrl = await presignPutUrl(c.env, `pending/${id}`, size)
    } catch (e) {
      // Never surface the signer's message — it can name the account and bucket.
      console.error('presign_failed', (e as Error).message)
      return c.json({ error: 'presign_failed' }, 500)
    }
  }

  const uploaderTag = await hashIp(ip)
  if (charged) {
    const quota = await checkDaily(c.env.QUOTA, uploaderTag, size, cfg.dailyCount, cfg.dailyBytes)
    if (!quota.ok) return c.json(quotaErrorBody(quota), 429)
  }

  // Parts go to the final key: it stays unreadable until finalize completes the
  // upload, and nothing can write to it afterwards.
  const parts = Math.ceil(size / PART_BYTES)
  const uploadId = multipart
    ? (await c.env.BUCKET.createMultipartUpload(`doc/${id}`, { httpMetadata: { contentType } })).uploadId
    : undefined

  const meta: DocMeta = {
    ...(uploadId ? { uploadId, parts } : {}),
    filename,
    contentType,
    size,
    chargedSize: 0,
    uploadedAt,
    expiresAt,
    finalized: false,
    uploaderTag,
    ownerTag,
    dailyCharged: charged,
    maxBytes: maxDoc,
  }
  await c.env.BUCKET.put(`meta/${id}.json`, JSON.stringify(meta), {
    httpMetadata: { contentType: 'application/json' },
  })

  const downloadUrl = docUrl(c.env.PUBLIC_ORIGIN, id, filename)
  return c.json({
    id, ...(uploadId ? { uploadId, partSize: PART_BYTES, parts } : { putUrl }),
    downloadUrl, rawUrl: `${downloadUrl}?raw=1`, filename, uploadedAt, expiresAt, size,
    ...(evicted.length ? { evicted } : {}),
  })
}

// Step 2 of a part upload. Runs outside the ledger's queue (see the default
// export) and streams, so many parts can be in flight at once.
app.put('/api/doc/part/:id/:n', async (c) => {
  const id = c.req.param('id')
  const n = Number(c.req.param('n'))
  const uploadId = c.req.header('x-upload-id')
  if (!isValidId(id) || !uploadId) return c.json({ error: 'bad_request', hint: 'Send x-upload-id from /api/doc/multipart.' }, 400)
  const metaObj = await c.env.BUCKET.get(`meta/${id}.json`)
  const meta = metaObj ? await metaObj.json<DocMeta>() : undefined
  if (!meta || meta.finalized || meta.uploadId !== uploadId) {
    return c.json({ error: 'not_found', hint: 'This upload is finished or was never started. Start again.' }, 404)
  }
  if (nonNegative(meta.expiresAt) <= Date.now()) return c.json({ error: 'expired' }, 410)
  const parts = nonNegative(meta.parts)
  if (!Number.isInteger(n) || n < 1 || n > parts) return c.json({ error: 'bad_part', parts }, 400)
  const expected = n < parts ? PART_BYTES : nonNegative(meta.size) - PART_BYTES * (parts - 1)
  if (Number(c.req.header('content-length')) !== expected || !c.req.raw.body) {
    return c.json({ error: 'bad_part_size', expected }, 400)
  }
  try {
    const part = await c.env.BUCKET.resumeMultipartUpload(`doc/${id}`, uploadId).uploadPart(n, c.req.raw.body)
    return c.json({ partNumber: part.partNumber, etag: part.etag })
  } catch (e) {
    // Its record stays: this runs outside the queue, and finalize may just be using it.
    if (partsGone(e)) return c.json(UPLOAD_GONE, 404)
    throw e
  }
})

// A still of a video, sent by an uploader that can make one, for the player and
// for link cards. Only while the upload is open, by whoever holds its uploadId.
const POSTER_MAX = 512 * 1024
app.put('/api/doc/poster/:id', async (c) => {
  const id = c.req.param('id')
  if (!isValidId(id)) return c.json({ error: 'bad_id' }, 400)
  if (Number(c.req.header('content-length') ?? '0') > POSTER_MAX) return c.json({ error: 'too_large', max: POSTER_MAX }, 413)
  const metaObj = await c.env.BUCKET.get(`meta/${id}.json`)
  const meta = metaObj ? await metaObj.json<DocMeta>() : undefined
  if (!meta || meta.finalized || !meta.uploadId || meta.uploadId !== c.req.header('x-upload-id')) {
    return c.json({ error: 'not_found' }, 404)
  }
  if (nonNegative(meta.expiresAt) <= Date.now()) return c.json({ error: 'expired' }, 410)
  const bytes = new Uint8Array(await c.req.arrayBuffer())
  if (bytes.byteLength > POSTER_MAX) return c.json({ error: 'too_large', max: POSTER_MAX }, 413)
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return c.json({ error: 'unsupported_format', supported: ['jpeg'] }, 415)
  await c.env.BUCKET.put(`poster/${id}.jpg`, bytes, { httpMetadata: { contentType: 'image/jpeg' } })
  await c.env.BUCKET.put(`meta/${id}.json`, JSON.stringify({ ...meta, poster: true }), { httpMetadata: { contentType: 'application/json' } })
  return c.json({ ok: true })
})

// Picture size and length as the uploader measured them: the page reserves the
// right box before the file arrives. Display only, so bad values are dropped.
function mediaFacts(value: unknown): Pick<DocMeta, 'width' | 'height' | 'duration'> {
  const v = (value && typeof value === 'object' ? value : {}) as Record<string, unknown>
  const width = Math.round(nonNegative(v.width)), height = Math.round(nonNegative(v.height)), duration = nonNegative(v.duration)
  return {
    ...(width && height && width <= 20_000 && height <= 20_000 ? { width, height } : {}),
    ...(duration ? { duration } : {}),
  }
}

// R2 no longer has the parts (its NoSuchUpload), so no retry can work.
const partsGone = (e: unknown) => (e as Error).message.includes('(10024)')
const UPLOAD_GONE = { error: 'not_found', hint: 'This upload has ended or was never started. Upload the file again.' }

// Step 3 is required: publish an immutable snapshot and charge its actual size.
// The still-valid PUT URL can only overwrite pending/, never the shared object.
app.post('/api/doc/finalize', async (c) => {
  const ip = clientIp(c.req.raw)
  const cfg = readConfig(c.env)
  let body: { id?: unknown; parts?: unknown; media?: unknown }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'bad_request' }, 400)
  }
  const id = String(body.id ?? '')
  if (!isValidId(id)) return c.json({ error: 'bad_id' }, 400)

  const metaObj = await c.env.BUCKET.get(`meta/${id}.json`)
  const meta = metaObj ? await metaObj.json<DocMeta>() : undefined
  if (!meta || !meta.uploaderTag) return c.json(UPLOAD_GONE, 404)
  if (meta.finalized) {
    if (!(await c.env.BUCKET.head(`doc/${id}`))) return c.json({ error: 'not_found' }, 404)
    return c.json({ id, size: meta.size, uploadedAt: meta.uploadedAt, expiresAt: meta.expiresAt, finalized: true })
  }
  if (nonNegative(meta.expiresAt) <= Date.now()) return c.json({ error: 'expired' }, 410)

  if (meta.uploadId) return finalizeParts(c, id, meta, ip, body)

  // For files under SIMPLE_UPLOAD_MAX, stream through the R2 binding (binds
  // size and body to one version). For larger files, head + server-side S3
  // CopyObject avoids Worker CPU/wall-time limits on multi-GB copies.
  const head = await c.env.BUCKET.head(`pending/${id}`)
  if (!head) return c.json({ error: 'not_found' }, 404)
  const maxDoc = nonNegative(meta.maxBytes) || cfg.maxDocBytes
  if (head.size === 0 || head.size > maxDoc) {
    await c.env.BUCKET.delete(`pending/${id}`)
    return c.json({ error: head.size === 0 ? 'empty' : 'too_large', max: maxDoc }, 413)
  }
  const useServerCopy = head.size > SIMPLE_UPLOAD_MAX
  const obj = useServerCopy ? null : await c.env.BUCKET.get(`pending/${id}`)
  if (!useServerCopy && !obj) return c.json({ error: 'not_found' }, 404)
  const actualSize = obj ? obj.size : head.size
  if (actualSize === 0 || actualSize > maxDoc) {
    await c.env.BUCKET.delete(`pending/${id}`)
    return c.json({ error: actualSize === 0 ? 'empty' : 'too_large', max: maxDoc }, 413)
  }
  if (!(await withinStorageCap(c.env.QUOTA, actualSize, cfg.maxTotalBytes))) {
    await c.env.BUCKET.delete(`pending/${id}`)
    return c.json(await storageFullBody(c.env.QUOTA, cfg.maxTotalBytes), 507)
  }
  const uploadedAt = Date.now()
  const charged = meta.dailyCharged !== false
  if (charged) {
    const quota = await chargeDailyTag(c.env.QUOTA, meta.uploaderTag, actualSize, cfg.dailyCount, cfg.dailyBytes)
    if (!quota.ok) {
      await c.env.BUCKET.delete(`pending/${id}`)
      return c.json(quotaErrorBody(quota), 429)
    }
  }
  const contentType = meta.contentType || DEFAULT_DOC_CONTENT_TYPE
  let storageAdjusted = false
  try {
    if (useServerCopy) {
      await copyR2Object(c.env, `pending/${id}`, `doc/${id}`, contentType, head.httpEtag)
    } else {
      await c.env.BUCKET.put(`doc/${id}`, obj!.body, {
        httpMetadata: { contentType },
      })
    }
    await addStorageUsed(c.env.QUOTA, actualSize)
    storageAdjusted = true
    await c.env.BUCKET.put(`meta/${id}.json`, JSON.stringify({
      ...meta,
      ...mediaFacts(body.media),
      size: actualSize,
      chargedSize: charged ? actualSize : 0,
      uploadedAt,
      expiresAt: uploadedAt + cfg.ttlMs,
      finalized: true,
    }), { httpMetadata: { contentType: 'application/json' } })
    await rememberUpload(c.env.GONE, id, uploadedAt, uploadedAt + cfg.ttlMs)
  } catch (e) {
    if (charged) await refundDaily(c.env.QUOTA, ip, actualSize, uploadedAt, meta.uploaderTag, true)
    if (storageAdjusted) await addStorageUsed(c.env.QUOTA, -actualSize)
    await c.env.BUCKET.delete(`doc/${id}`)
    throw e
  }
  await c.env.BUCKET.delete(`pending/${id}`)
  return c.json({ id, size: actualSize, uploadedAt, expiresAt: uploadedAt + cfg.ttlMs, finalized: true })
})

// Publish a part upload: every part has the exact size checked in step 2, so
// the declared size is the real one and quotas can be charged before R2 joins
// the parts. Nothing is copied.
async function finalizeParts(
  c: Context<{ Bindings: Bindings }>, id: string, meta: DocMeta, ip: string, body: { parts?: unknown; media?: unknown },
) {
  const cfg = readConfig(c.env)
  const size = nonNegative(meta.size)
  if (!Array.isArray(body.parts) || body.parts.length !== meta.parts) {
    return c.json({ error: 'missing_parts', parts: meta.parts, hint: 'Send every part as {"partNumber", "etag"}.' }, 400)
  }
  const parts = body.parts
    .map((p) => ({ partNumber: Number(p?.partNumber), etag: String(p?.etag ?? '') }))
    .sort((a, b) => a.partNumber - b.partNumber)
  if (parts.some((p, i) => p.partNumber !== i + 1 || !p.etag)) {
    return c.json({ error: 'missing_parts', parts: meta.parts, hint: 'Send every part as {"partNumber", "etag"}.' }, 400)
  }
  // No cap counts unfinished parts, so a refused upload ends here. Its record goes
  // with the parts: a repeated finalize must get 404, not work on a dead upload.
  const refuse = async <T extends { hint: string }>(refusal: T, status: 429 | 507) => {
    await deleteUpload(c.env, id, ip, undefined)
    return c.json({ ...refusal, hint: `${refusal.hint} The parts of this upload are deleted: start it again, do not repeat finalize.` }, status)
  }
  if (!(await withinStorageCap(c.env.QUOTA, size, cfg.maxTotalBytes))) {
    return refuse(await storageFullBody(c.env.QUOTA, cfg.maxTotalBytes), 507)
  }
  const uploadedAt = Date.now()
  const expiresAt = uploadedAt + cfg.ttlMs
  const charged = meta.dailyCharged !== false
  if (charged) {
    const quota = await chargeDailyTag(c.env.QUOTA, meta.uploaderTag!, size, cfg.dailyCount, cfg.dailyBytes)
    if (!quota.ok) return refuse(quotaErrorBody(quota), 429)
  }
  let storageCharged = false
  try {
    // A retry after a lost response finds the object already joined.
    if (!(await c.env.BUCKET.head(`doc/${id}`))) await c.env.BUCKET.resumeMultipartUpload(`doc/${id}`, meta.uploadId!).complete(parts)
    await addStorageUsed(c.env.QUOTA, size)
    storageCharged = true
    const { uploadId: _, parts: __, ...rest } = meta
    await c.env.BUCKET.put(`meta/${id}.json`, JSON.stringify({
      ...rest, ...mediaFacts(body.media), chargedSize: charged ? size : 0, uploadedAt, expiresAt, finalized: true,
    } satisfies DocMeta), { httpMetadata: { contentType: 'application/json' } })
    await rememberUpload(c.env.GONE, id, uploadedAt, expiresAt)
  } catch (e) {
    if (charged) await refundDaily(c.env.QUOTA, ip, size, uploadedAt, meta.uploaderTag, true)
    if (storageCharged) await addStorageUsed(c.env.QUOTA, -size)
    console.error('finalize_parts_failed', (e as Error).message)
    if (partsGone(e)) {
      await deleteUpload(c.env, id, ip, undefined)
      return c.json(UPLOAD_GONE, 404)
    }
    return c.json({ error: 'finalize_failed', hint: 'Retry finalize with the same parts. If it fails again, upload the file again.' }, 502)
  }
  return c.json({ id, size, uploadedAt, expiresAt, finalized: true })
}

// One link for several uploads. Holding the ids is the permission, as with
// every other share link. The list ends when its first file does.
const COLLECTION_MAX = 100
app.post('/api/collection', async (c) => {
  const { success } = await c.env.UPLOAD_LIMITER.limit({ key: clientIp(c.req.raw) })
  if (!success) return rateLimitedJson(c)
  const body = await c.req.json<{ ids?: unknown }>().catch(() => ({ ids: undefined }))
  const ids = [...new Set(Array.isArray(body?.ids) ? body.ids.map(String) : [])]
  if (ids.length < 2 || ids.length > COLLECTION_MAX || !ids.every(isValidId)) {
    return c.json({ error: 'bad_ids', hint: `Send {"ids": [...]} with 2 to ${COLLECTION_MAX} upload ids.` }, 400)
  }
  const cfg = readConfig(c.env)
  const origin = c.env.PUBLIC_ORIGIN
  const files = await Promise.all(ids.map(async (id) => {
    const metaObj = await c.env.BUCKET.get(`meta/${id}.json`)
    if (metaObj) {
      const m = await metaObj.json<DocMeta>()
      if (!m.finalized || m.collection) return undefined
      const filename = sanitizeFilename(m.filename || id)
      const url = docUrl(origin, id, filename)
      return { id, filename, size: nonNegative(m.size), contentType: m.contentType || DEFAULT_DOC_CONTENT_TYPE, url, rawUrl: `${url}?raw=1`, expiresAt: nonNegative(m.expiresAt) }
    }
    const image = await findImage(c.env.BUCKET, id)
    if (!image) return undefined
    const url = `${origin}/i/${id}.${image.format}`
    const at = Number(image.head.customMetadata?.uploadedAt) || image.head.uploaded.getTime()
    return { id, filename: `${id}.${image.format}`, size: image.head.size, contentType: contentTypeFor(image.format), url, rawUrl: `${url}?raw=1`, expiresAt: at + cfg.ttlMs }
  }))
  const now = Date.now()
  const missing = ids.filter((_, i) => !files[i] || (files[i].expiresAt > 0 && files[i].expiresAt <= now))
  if (missing.length) return c.json({ error: 'not_found', missing, hint: 'These ids are not finished uploads.' }, 404)

  const id = generateId(16)
  const uploadedAt = Date.now()
  const ends = files.map((f) => f!.expiresAt).filter((t) => t > 0)
  const expiresAt = ends.length ? Math.min(...ends) : 0
  const manifest = JSON.stringify({ files })
  const size = new TextEncoder().encode(manifest).byteLength
  if (!(await withinStorageCap(c.env.QUOTA, size, cfg.maxTotalBytes))) {
    return c.json(await storageFullBody(c.env.QUOTA, cfg.maxTotalBytes), 507)
  }
  await c.env.BUCKET.put(`doc/${id}`, manifest, { httpMetadata: { contentType: COLLECTION_TYPE } })
  await c.env.BUCKET.put(`meta/${id}.json`, JSON.stringify({
    filename: `${ids.length} files`, contentType: COLLECTION_TYPE, size, chargedSize: 0, uploadedAt, expiresAt,
    finalized: true, uploaderTag: await hashIp(clientIp(c.req.raw)),
    ownerTag: await ownerTagFrom(c.req.header(OWNER_TOKEN_HEADER)), collection: ids,
  } satisfies DocMeta), { httpMetadata: { contentType: 'application/json' } })
  await addStorageUsed(c.env.QUOTA, size)
  await rememberUpload(c.env.GONE, id, uploadedAt, expiresAt)
  return c.json({ id, url: `${origin}/c/${id}`, count: ids.length, size, uploadedAt, expiresAt })
})

registerShareRoutes(app)

// Usage for the requester (their daily quota) + the shared storage cap. Used
// by the UI's usage bars. Read-only — never charges anything.
app.get('/api/usage', async (c) => {
  // Varies by the x-admin-key header, so it must never sit in a shared cache.
  c.header('cache-control', 'no-store')
  const adminCheck = await adminStatus(c)
  if (adminCheck.locked !== undefined) return adminLockedJson(c, adminCheck.locked)
  const admin = adminCheck.admin
  const ip = clientIp(c.req.raw)
  const cfg = readConfig(c.env)
  const [used, daily] = await Promise.all([
    getStorageUsed(c.env.QUOTA),
    readDailyUsage(c.env.QUOTA, ip),
  ])
  // `admin` lets the UI show whether the key it stored is actually accepted —
  // without it a wrong password still reads as "unlocked" client-side and the
  // user only finds out when an oversized upload is rejected.
  return c.json({
    storage: { used, cap: cfg.maxTotalBytes },
    daily: {
      count: daily.count,
      countMax: cfg.dailyCount,
      bytes: daily.bytes,
      bytesMax: cfg.dailyBytes,
    },
    admin,
    docMax: admin ? cfg.maxAdminDocBytes : cfg.maxDocBytes,
    // The command line tool asks for this before it sends "keep": an older Worker
    // would ignore that and delete the files the tool has just uploaded.
    makeRoomKeeps: true,
  })
})

// List uploads the caller can claim: everything whose owner token matches the
// caller's (see src/owner.ts), or — when the owner sends the admin password —
// every upload on the instance. Lets a secondary device see and delete uploads
// it never had in local history.
//
// Personal-scale instance: a bounded full-bucket scan is fine here, but the
// metadata reads are issued in parallel batches. Sequentially awaiting one R2
// GET per object meant a single request could issue thousands of round-trips
// and hit the Worker duration limit.
const MINE_SCAN_CAP = 5000 // safety bound on objects scanned per prefix
const MINE_FETCH_CONCURRENCY = 50

// Abandoned presign sidecars may be cleaned up, but they never hold daily quota.
const ABANDONED_PRESIGN_MS = 30 * 60 * 1000

type OwnedItem = RoomCandidate & {
  // Matched by the caller's owner token; admin matches everything.
  byToken: boolean
  matchedBy: 'token' | 'admin'
  contentType: string
  expiresAt: number
  url: string
  finalized: boolean
  format?: ImageFormat
  collection?: string[]
}

async function listOwned(
  env: Bindings,
  ip: string,
  callerOwnerTag: string | undefined,
  admin: boolean,
): Promise<OwnedItem[]> {
  const cfg = readConfig(env)
  const callerIpTag = await hashIp(ip)
  const owns = (itemOwnerTag: unknown) =>
    ownsItem({ admin, itemOwnerTag, callerOwnerTag })
  // How the caller came to own an item. Clients must not bulk-delete anything
  // but 'token' matches: admin sees all uploads but they are not the caller's.
  const matchedBy = (itemOwnerTag: unknown): OwnedItem['matchedBy'] => {
    if (callerOwnerTag && itemOwnerTag === callerOwnerTag) return 'token'
    return 'admin'
  }

  const items: OwnedItem[] = []

  // Docs: metadata lives in meta/{id}.json.
  const metaKeys: string[] = []
  let cursor: string | undefined
  do {
    const listed = await env.BUCKET.list({ prefix: 'meta/', cursor, limit: 1000 })
    for (const obj of listed.objects) {
      if (metaKeys.length >= MINE_SCAN_CAP) break
      const id = obj.key.slice('meta/'.length).replace(/\.json$/, '')
      if (isValidId(id)) metaKeys.push(obj.key)
    }
    cursor = listed.truncated ? listed.cursor : undefined
  } while (cursor && metaKeys.length < MINE_SCAN_CAP)

  for (let i = 0; i < metaKeys.length; i += MINE_FETCH_CONCURRENCY) {
    const batch = metaKeys.slice(i, i + MINE_FETCH_CONCURRENCY)
    const metas = await Promise.all(batch.map(async (key) => {
      const metaObj = await env.BUCKET.get(key)
      if (!metaObj) return undefined
      const meta = await metaObj.json<DocMeta>().catch(() => undefined)
      return meta ? { key, meta } : undefined
    }))
    for (const entry of metas) {
      if (!entry) continue
      const { key, meta } = entry
      if (!owns(meta.ownerTag)) continue
      const id = key.slice('meta/'.length).replace(/\.json$/, '')
      const filename = meta.filename || id
      const finalized = meta.finalized === true
      const uploadedAt = nonNegative(meta.uploadedAt)
      items.push({
        kind: 'doc', id, filename, finalized,
        byToken: !!callerOwnerTag && meta.ownerTag === callerOwnerTag,
        matchedBy: matchedBy(meta.ownerTag),
        contentType: meta.contentType || 'application/octet-stream',
        // Only finalized docs are counted against the storage cap.
        size: finalized ? nonNegative(meta.size) : 0,
        chargedSize: chargedDocSize(meta, 0),
        uploadedAt,
        expiresAt: nonNegative(meta.expiresAt),
        url: meta.collection ? `${env.PUBLIC_ORIGIN}/c/${id}` : docUrl(env.PUBLIC_ORIGIN, id, filename),
        collection: meta.collection,
        refundsDaily: finalized && chargedDocSize(meta, 0) > 0 && refundsCallerToday(callerIpTag, uploadedAt, meta.uploaderTag),
      })
    }
  }

  // Images: tags live in R2 customMetadata, returned by list() — no per-object
  // fetch needed. Images never count against the daily doc quota.
  cursor = undefined
  let scanned = 0
  do {
    // include:['customMetadata'] is supported at runtime but missing from the
    // pinned R2ListOptions types — cast to reach it.
    const listed = await env.BUCKET.list({ prefix: 'img/', cursor, limit: 1000, include: ['customMetadata'] } as R2ListOptions)
    for (const obj of listed.objects) {
      if (++scanned > MINE_SCAN_CAP) break
      // parseImageKey also filters out the img/{id}.ocr.json sidecars.
      const parsed = parseImageKey(obj.key)
      if (!parsed) continue
      const { id, format } = parsed
      const cm = obj.customMetadata || {}
      if (!owns(cm.ownerTag)) continue
      const uploadedAt = Number(cm.uploadedAt) || 0
      items.push({
        kind: 'image', id, format, filename: `${id}.${format}`, finalized: true,
        byToken: !!callerOwnerTag && cm.ownerTag === callerOwnerTag,
        matchedBy: matchedBy(cm.ownerTag),
        contentType: contentTypeFor(format),
        size: obj.size || 0,
        chargedSize: 0,
        uploadedAt,
        expiresAt: uploadedAt ? uploadedAt + cfg.ttlMs : 0,
        url: `${env.PUBLIC_ORIGIN}/i/${id}.${format}`,
        refundsDaily: false,
      })
    }
    cursor = listed.truncated ? listed.cursor : undefined
  } while (cursor && scanned <= MINE_SCAN_CAP)

  return items
}

app.get('/api/mine', async (c) => {
  const adminCheck = await adminStatus(c)
  if (adminCheck.locked !== undefined) return adminLockedJson(c, adminCheck.locked)
  const admin = adminCheck.admin
  const callerOwnerTag = await ownerTagFrom(c.req.header(OWNER_TOKEN_HEADER))
  const owned = await listOwned(c.env, clientIp(c.req.raw), callerOwnerTag, admin)
  const items = owned
    .filter((item) => item.finalized)
    .sort((a, b) => b.uploadedAt - a.uploadedAt)
    .map((item) => item.kind === 'doc'
      ? {
          kind: 'doc', id: item.id, filename: item.filename, contentType: item.contentType,
          size: item.size, uploadedAt: item.uploadedAt, expiresAt: item.expiresAt,
          url: item.url, rawUrl: `${item.url}?raw=1`, matchedBy: item.matchedBy,
        }
      : {
          kind: 'image', id: item.id, format: item.format, contentType: item.contentType,
          size: item.size, uploadedAt: item.uploadedAt, expiresAt: item.expiresAt, url: item.url,
          matchedBy: item.matchedBy,
        })
  c.header('cache-control', 'no-store')
  return c.json({ items, admin })
})

type RoomItem = Pick<RoomCandidate, 'id' | 'kind' | 'filename' | 'size' | 'uploadedAt'>
type RoomResult = {
  fits: boolean
  need: RoomNeed
  shortfall: RoomNeed
  deleted: RoomItem[]
  wouldDelete: RoomItem[]
}

const roomItem = ({ id, kind, filename, size, uploadedAt }: RoomCandidate): RoomItem =>
  ({ id, kind, filename, size, uploadedAt })

// Delete the caller's oldest uploads until one more upload of `bytes` fits
// under every cap that currently blocks it. Only uploads made with the caller's
// owner token are candidates: the IP fallback /api/mine uses for untagged
// uploads would let one person behind a shared NAT evict another's files, and
// the admin key does not widen the set either. When the caller can't free
// enough, nothing is deleted. `keep` names uploads to leave alone: those the
// same command has just made. `only` names all that may go: those a person was
// shown and agreed to, which may no longer be the oldest ones.
async function makeRoom(
  env: Bindings,
  ip: string,
  callerOwnerTag: string | undefined,
  bytes: number,
  dailyCharged: boolean,
  dryRun: boolean,
  keep: string[] = [],
  only?: string[],
): Promise<RoomResult> {
  const cfg = readConfig(env)
  const [storageUsed, daily] = await Promise.all([getStorageUsed(env.QUOTA), readDailyUsage(env.QUOTA, ip)])
  const need = computeNeed({
    bytes,
    storageUsed,
    storageCap: cfg.maxTotalBytes,
    dailyCharged,
    dailyCount: daily.count,
    dailyCountMax: cfg.dailyCount,
    dailyBytes: daily.bytes,
    dailyBytesMax: cfg.dailyBytes,
  })
  const none: RoomNeed = { storageBytes: 0, dailyCount: 0, dailyBytes: 0 }
  if (!isBlocked(need)) return { fits: true, need, shortfall: none, deleted: [], wouldDelete: [] }
  if (!callerOwnerTag) return { fits: false, need, shortfall: need, deleted: [], wouldDelete: [] }

  const cutoff = Date.now() - ABANDONED_PRESIGN_MS
  const owned = await listOwned(env, ip, callerOwnerTag, false)
  const candidates = owned.filter((item) => item.byToken && !keep.includes(item.id) && (!only || only.includes(item.id)) && (item.finalized || item.uploadedAt < cutoff))
  const plan = planRoom(candidates, need)
  const planned = plan.evict.map(roomItem)
  if (!plan.fits || dryRun) {
    return { fits: plan.fits, need, shortfall: plan.shortfall, deleted: [], wouldDelete: planned }
  }
  for (const item of plan.evict) await deleteUpload(env, item.id, ip, callerOwnerTag)
  return { fits: true, need, shortfall: plan.shortfall, deleted: planned, wouldDelete: [] }
}

// Make room for an upload of `bytes` (default 0: just one more upload) by
// deleting the caller's oldest uploads. `dryRun: true` reports the plan only.
app.post('/api/make-room', async (c) => {
  let body: { bytes?: unknown; dryRun?: unknown } = {}
  const text = await c.req.text()
  if (text.trim()) {
    try { body = JSON.parse(text) } catch { return c.json({ error: 'bad_request' }, 400) }
  }
  const bytes = Number(body.bytes ?? 0)
  if (!Number.isFinite(bytes) || bytes < 0) {
    return c.json({ error: 'bad_size', hint: 'bytes must be a non-negative number (the size of the upload you want to fit).' }, 400)
  }
  const dryRun = body.dryRun === true
  const callerOwnerTag = await ownerTagFrom(c.req.header(OWNER_TOKEN_HEADER))
  if (!callerOwnerTag) {
    return c.json({
      error: 'owner_token_required',
      hint: 'Send x-owner-token: <16-128 chars of A-Za-z0-9_-> on your uploads and on this call; ' +
        'only uploads made with that token can be deleted to make room.',
    }, 400)
  }
  const adminCheck = await adminStatus(c)
  if (adminCheck.locked !== undefined) return adminLockedJson(c, adminCheck.locked)
  // No upload of this size would be accepted, so deleting for it helps nobody.
  const maxDoc = adminCheck.admin ? FORCED_DOC_MAX : readConfig(c.env).maxDocBytes
  if (bytes > maxDoc) return c.json(tooLargeBody(maxDoc), 413)
  const result = await makeRoom(c.env, clientIp(c.req.raw), callerOwnerTag, bytes, !adminCheck.admin, dryRun)
  c.header('cache-control', 'no-store')
  if (!result.fits) {
    return c.json({
      error: 'cannot_make_room',
      ...result,
      hint: 'Your own uploads are not enough to free the space needed; nothing was deleted. ' +
        'Only uploads made with this x-owner-token count, and only today\'s uploads from this IP give back daily quota. ' +
        'Wait for the daily reset or for uploads to expire.',
    }, 409)
  }
  return c.json({ dryRun, ...result })
})

// Metadata for either an image (id) or a doc (id).
app.get('/api/info/:id', async (c) => {
  c.header('cache-control', 'no-store')
  const id = c.req.param('id')
  if (!isValidId(id)) return c.json({ error: 'bad_id' }, 400)

  const cfg = readConfig(c.env)

  const found = await findImage(c.env.BUCKET, id)
  if (found) {
    const img = found.head
    const uploadedAt = Number(img.customMetadata?.uploadedAt ?? img.uploaded.getTime())
    return c.json({
      id,
      kind: 'image',
      format: found.format,
      contentType: contentTypeFor(found.format),
      size: img.size,
      uploadedAt,
      expiresAt: uploadedAt + cfg.ttlMs,
    })
  }

  const metaObj = await c.env.BUCKET.get(`meta/${id}.json`)
  if (metaObj) {
    const meta = await metaObj.json<Record<string, unknown>>()
    // uploaderTag/ownerTag are internal (they authorise quota refunds and
    // ownership) — never expose them.
    delete meta.uploaderTag
    delete meta.ownerTag
    delete meta.uploadId
    // A collection's ids are live share links, even after the first one expires.
    if (meta.collection && nonNegative(meta.expiresAt) <= Date.now()) meta.collection = []
    return c.json({ id, kind: 'doc', ...meta })
  }

  return c.json({ error: 'not_found' }, 404)
})

// Delete an image or doc by id. The link/id is the capability — anyone holding
// it can delete the file (no accounts exist). Frees the global storage counter
// and refunds the uploader's daily quota when the uploader (same IP, or the
// holder of the upload's owner token) deletes a file uploaded today.
// With `onlyOf`, an upload with another owner tag stays as it is.
async function deleteUpload(
  env: Bindings,
  id: string,
  ip: string,
  callerOwnerTag: string | undefined,
  onlyOf?: string,
): Promise<{ kind: 'image'; format: ImageFormat } | { kind: 'doc' } | { kind: 'other_owner' } | undefined> {
  const found = await findImage(env.BUCKET, id)
  if (found) {
    if (onlyOf !== undefined && found.head.customMetadata?.ownerTag !== onlyOf) return { kind: 'other_owner' }
    const size = found.head.size
    await env.BUCKET.delete(found.key)
    await env.BUCKET.delete(`img/${id}.ocr.json`)
    await addStorageUsed(env.QUOTA, -size)
    await rememberDelete(env.GONE, id, Number(found.head.customMetadata?.uploadedAt) || 0, Date.now())
    return { kind: 'image', format: found.format }
  }

  const doc = await env.BUCKET.head(`doc/${id}`)
  const metaObj = await env.BUCKET.get(`meta/${id}.json`)
  const meta = metaObj ? await metaObj.json<DocMeta>() : undefined
  if (!doc && !meta) return undefined
  if (onlyOf !== undefined && meta?.ownerTag !== onlyOf) return { kind: 'other_owner' }

  const chargedSize = chargedDocSize(meta, doc?.size ?? 0)
  const uploadedAt = Number(meta?.uploadedAt ?? 0)
  const uploaderTag = typeof meta?.uploaderTag === 'string' ? meta.uploaderTag : undefined
  const callerOwns = !!callerOwnerTag && meta?.ownerTag === callerOwnerTag
  const finalized = meta?.finalized === true
  const finalizedSize = finalized ? nonNegative(meta?.size) : 0
  if (doc) await env.BUCKET.delete(`doc/${id}`)
  await env.BUCKET.delete(`pending/${id}`)
  if (meta?.poster) await env.BUCKET.delete(`poster/${id}.jpg`)
  if (meta?.uploadId) await env.BUCKET.resumeMultipartUpload(`doc/${id}`, meta.uploadId).abort().catch(() => undefined)
  await env.BUCKET.delete(`meta/${id}.json`)
  if (finalized) await rememberDelete(env.GONE, id, uploadedAt, Date.now())
  // Only un-charge bytes the counter was actually charged (docs are charged
  // at /finalize). An un-finalized orphan never hit the counter.
  //
  // A doc with no meta sidecar is unattributable: we cannot tell whether
  // /finalize ever charged it, and guessing either way corrupts the counter.
  // Leave it alone — the half-hourly cron re-sums the bucket and repairs the
  // value from ground truth (see reconcileStorage in src/storage.ts).
  if (finalizedSize > 0) await addStorageUsed(env.QUOTA, -finalizedSize)
  await refundDaily(env.QUOTA, ip, chargedSize, uploadedAt, uploaderTag, callerOwns)
  return { kind: 'doc' }
}

// Taking down a link to several files takes down the files: whoever opened it
// has their own links too. Not in deleteUpload, because making room may evict
// the link of files that have to stay. The link itself goes last, so after a
// failure the same call finds the files that are left.
// A file that another living link of the owner shows stays, and so does every
// file of a link that has expired: they were shared for longer than this link.
async function deleteCollection(env: Bindings, id: string, meta: DocMeta, ip: string, callerOwnerTag: string | undefined) {
  const living = (expiresAt: number) => !expiresAt || expiresAt > Date.now()
  const expired = !living(nonNegative(meta.expiresAt))
  const byOwner = !!callerOwnerTag && callerOwnerTag === meta.ownerTag
  const elsewhere = new Map<string, string>()
  if (!expired && meta.ownerTag) {
    for (const item of await listOwned(env, ip, meta.ownerTag, false)) {
      if (item.id === id || !living(item.expiresAt)) continue
      // The other link may show more files, so only its owner gets to see it.
      for (const member of item.collection ?? []) elsewhere.set(member, byOwner ? `also in ${item.url}` : 'also in another link')
    }
  }
  const gone: string[] = [], left: Array<[id: string, reason: string]> = []
  let failed = false
  for (const member of meta.collection ?? []) {
    const reason = expired ? 'this link had expired, the file has not' : elsewhere.get(member)
    if (reason) {
      if (await env.BUCKET.head(`meta/${member}.json`) || await findImage(env.BUCKET, member)) left.push([member, reason])
      continue
    }
    try {
      // Anyone may gather any file whose id they know, so only the owner's own go.
      const result = await deleteUpload(env, member, ip, callerOwnerTag, meta.ownerTag ?? '')
      if (result?.kind === 'other_owner') left.push([member, 'not uploaded with the token of this link'])
      else if (result) gone.push(member)
    } catch (e) {
      console.error('delete_member_failed', (e as Error).message)
      left.push([member, 'could not be deleted'])
      failed = true
    }
  }
  const stillOnline: Array<{ id: string; filename: string; url: string; reason: string }> = []
  // An expired link tells nobody else where its files are.
  if (left.length && (!expired || byOwner)) {
    const list = await env.BUCKET.get(`doc/${id}`)
    const { files } = list ? await list.json<{ files: Array<{ id: string; filename: string; url: string; expiresAt: number }> }>() : { files: [] }
    for (const [member, reason] of left) {
      const { filename, url, expiresAt } = files.find((f) => f.id === member) ?? { filename: member, url: `${env.PUBLIC_ORIGIN}/d/${member}`, expiresAt: 0 }
      if (living(expiresAt)) stillOnline.push({ id: member, filename, url, reason })
    }
  }
  if (!failed) await deleteUpload(env, id, ip, callerOwnerTag)
  return { files: gone.length, fileIds: gone, stillOnline, failed }
}

async function deleteResponse(c: Context<{ Bindings: Bindings }>, id: string) {
  const callerOwnerTag = await ownerTagFrom(c.req.header(OWNER_TOKEN_HEADER))
  const ip = clientIp(c.req.raw)
  const meta = await (await c.env.BUCKET.get(`meta/${id}.json`))?.json<DocMeta>()
  if (meta?.collection) {
    const { failed, stillOnline, ...done } = await deleteCollection(c.env, id, meta, ip, callerOwnerTag)
    // An error status, because older clients say "deleted" to anything else.
    if (failed) {
      return c.json({ error: 'delete_incomplete', id, ...done, stillOnline, hint: 'Some files could not be deleted. Delete the same link again to finish.' }, 500)
    }
    if (stillOnline.length) {
      return c.json({ error: 'files_still_online', id, ...done, stillOnline, hint: 'The link is gone, but these files are still online. Delete each by its own URL.' }, 409)
    }
    return c.json({ deleted: true, id, kind: 'doc', ...done })
  }
  const result = await deleteUpload(c.env, id, ip, callerOwnerTag)
  if (!result) return c.json({ error: 'not_found', hint: 'Already deleted or expired.' }, 404)
  return c.json({ deleted: true, id, ...result })
}

app.post('/api/delete', async (c) => {
  let body: { id?: unknown }
  try {
    body = await c.req.json()
  } catch {
    return c.json({ error: 'bad_request', hint: 'Send JSON: {"id": "<id from the share URL>"}' }, 400)
  }
  const id = String(body.id ?? '')
  if (!isValidId(id)) return c.json({ error: 'bad_id' }, 400)
  return deleteResponse(c, id)
})

// `curl -X DELETE <share URL>` — the URL an agent already holds is enough.
// Browsers can't reach these cross-origin: a DELETE needs a CORS preflight,
// which /d/ and /i/ never answer, and the Origin check backs that up.
const deleteByPath = (id: string) => async (c: Context<{ Bindings: Bindings }>) => {
  if (isForbiddenCrossOrigin(c.req.header('origin'), c.env.PUBLIC_ORIGIN)) {
    return c.json({ error: 'forbidden_origin' }, 403)
  }
  if (!isValidId(id)) return c.json({ error: 'bad_id' }, 400)
  return deleteResponse(c, id)
}
app.delete('/d/:id/:filename', (c) => deleteByPath(c.req.param('id'))(c))
app.delete('/d/:id', (c) => deleteByPath(c.req.param('id'))(c))
app.delete('/c/:id', (c) => deleteByPath(c.req.param('id'))(c))
app.delete('/i/:filename{[A-Za-z0-9]+\\.(webp|png)}', (c) => {
  const parsed = parseImageKey(`img/${c.req.param('filename')}`)
  if (!parsed) return c.json({ error: 'bad_id' }, 400)
  return deleteByPath(parsed.id)(c)
})

// ----------------------------------------------------------------------------
function chargedDocSize(meta: DocMeta | undefined, fallback: number): number {
  return meta?.chargedSize !== undefined ? nonNegative(meta.chargedSize) : nonNegative(meta?.size) || nonNegative(fallback)
}

// A single ledger owns admission and accounting for this personal-scale service.
// Serializing entire handlers (not just each storage access) closes check/write
// races across finalize, uploads, deletes, make-room, and cron reconciliation.
export class UploadLedger {
  private tail: Promise<unknown> = Promise.resolve()
  private readonly counters: CounterStore
  // Pictures whose text is being read, and who waits for that. The picture itself
  // stays outside: beside a large upload it could exceed the memory of this object.
  private readonly reading = new Map<string, { over: Promise<void>; end: () => void; timer: ReturnType<typeof setTimeout> }>()

  constructor(private readonly state: DurableObjectState, private readonly env: Bindings) {
    this.counters = durableCounters(state.storage)
    state.blockConcurrencyWhile(async () => {
      if (await state.storage.get('initialized')) return
      await reconcileStorage(this.counters, env.BUCKET)
      await state.storage.put('initialized', true)
    })
  }

  fetch(req: Request): Promise<Response> {
    // Reading why a link ended changes nothing, so it does not wait in the queue.
    const gone = /^\/internal\/gone\/([A-Za-z0-9]+)$/.exec(new URL(req.url).pathname)
    if (gone) {
      return recall(this.state.storage, gone[1]).then((t) => t ? Response.json(t) : new Response(null, { status: 404 }))
    }
    const ocr = /^\/internal\/ocr\/([A-Za-z0-9]+)$/.exec(new URL(req.url).pathname)
    if (ocr) return req.method === 'POST' ? this.beginReading(ocr[1]) : this.endReading(ocr[1], req)
    return this.queued(async () => {
      if (new URL(req.url).pathname === '/internal/reconcile') {
        await reconcileStorage(this.counters, this.env.BUCKET)
        await pruneCounters(this.state.storage)
        await pruneTombstones(this.state.storage, Date.now())
        return new Response(null, { status: 204 })
      }
      return app.fetch(req, { ...this.env, QUOTA: this.counters, GONE: this.state.storage }, this.state as unknown as ExecutionContext)
    })
  }

  private queued(work: () => Promise<Response>): Promise<Response> {
    const result = this.tail.then(work)
    this.tail = result.catch(() => undefined)
    return result
  }

  private async beginReading(id: string): Promise<Response> {
    for (let other; (other = this.reading.get(id));) await other.over
    let end = () => {}
    const over = new Promise<void>((done) => { end = () => { this.reading.delete(id); done() } })
    // Longer than Gemini gets: a request that was cut off never says that it is over.
    this.reading.set(id, { over, end, timer: setTimeout(() => end(), 90_000) })
    return new Response(null, { status: 204 })
  }

  private async endReading(id: string, req: Request): Promise<Response> {
    const turn = this.reading.get(id)
    if (turn) clearTimeout(turn.timer)
    try {
      if (req.method === 'DELETE') return new Response(null, { status: 204 })
      const text = await req.text()
      // In the queue, because the text of a picture must not outlive it: a delete comes
      // before this and leaves no picture, or after it and takes the text along.
      return await this.queued(async () => {
        const found = await findImage(this.env.BUCKET, id)
        if (!found || imageEnded(this.env, found.head)) return new Response(null, { status: 404 })
        await this.env.BUCKET.put(`img/${id}.ocr.json`, text, { httpMetadata: { contentType: 'application/json' } })
        return new Response(null, { status: 204 })
      })
    } finally {
      turn?.end()
    }
  }
}

export default {
  fetch: async (req: Request, env: Bindings, ctx: ExecutionContext) => {
    const path = new URL(req.url).pathname
    if (path.startsWith('/internal/')) return new Response(null, { status: 404 })
    // Parts carry no accounting: finalize does it. They stream to R2 directly.
    if (req.method === 'PUT' && path.startsWith('/api/doc/part/')) return app.fetch(req, env, ctx)
    // Text recognition changes no accounting and waits for Gemini: in the queue it would
    // hold up everybody's uploads, deletes and lists.
    if (req.method === 'POST' && path.startsWith('/api/ocr/')) return app.fetch(req, env, ctx)
    if ((req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') || path === '/api/usage' || path === '/api/mine') {
      // Receive the body before joining the ledger queue: one slow client must not stall
      // every other upload, finalize, delete and usage request. Bound control requests
      // before decoding JSON, including requests without a Content-Length.
      if (req.body && path.startsWith('/api/') && path !== '/api/upload') {
        // Finalizing 5 GB lists 299 parts, and R2's part etags can be long.
        const max = path.startsWith('/api/doc/poster/') ? POSTER_MAX : 256 * 1024
        const tooLarge = () => Response.json({ error: 'too_large', max }, { status: 413, headers: { 'access-control-allow-origin': '*' } })
        if (Number(req.headers.get('content-length')) > max) return tooLarge()
        const chunks: Uint8Array[] = []
        let length = 0
        const reader = req.body.getReader()
        for (;;) {
          const { value, done } = await reader.read()
          if (done) break
          length += value.byteLength
          if (length > max) { void reader.cancel(); return tooLarge() }
          chunks.push(value)
        }
        req = new Request(req, { body: new Blob(chunks) })
      } else if (req.body && Number(req.headers.get('content-length') ?? '0') <= SIMPLE_UPLOAD_MAX) {
        req = new Request(req, { body: await req.arrayBuffer() })
      }
      return env.LEDGER.get(env.LEDGER.idFromName('uploads')).fetch(req)
    }
    return app.fetch(req, env, ctx)
  },
  scheduled: (_event: ScheduledController, env: Bindings, ctx: ExecutionContext) => {
    ctx.waitUntil(env.LEDGER.get(env.LEDGER.idFromName('uploads')).fetch('https://ledger/internal/reconcile'))
  },
}
