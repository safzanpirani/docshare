// Sends one file in parts. A part that fails is sent again; a tab that closes
// mid-upload can continue when the same file is picked again, because the parts
// already sent are remembered in this browser.
const STORE = 'docshare.unfinished'
const LANES = 3
const TRIES = 6

const sleep = (ms, signal) => new Promise((done, fail) => {
  signal?.throwIfAborted()
  const t = setTimeout(done, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); fail(new DOMException('', 'AbortError')) }, { once: true })
})
const online = (signal) => navigator.onLine === false ? new Promise((done, fail) => {
  signal.throwIfAborted()
  const abort = () => fail(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  addEventListener('online', () => { signal.removeEventListener('abort', abort); done() }, { once: true, signal })
}) : undefined

const load = () => { try { return JSON.parse(localStorage.getItem(STORE) || '{}') } catch { return {} } }
const save = (all) => { try { localStorage.setItem(STORE, JSON.stringify(all)) } catch { /* resuming is a convenience */ } }
const keyOf = (file) => `${file.name}|${file.size}|${file.lastModified}`
// Unfinished uploads end after 24 hours on the server.
const usable = (job) => !!job?.hashes && Date.now() - job.at <= 20 * 3600 * 1000
function forget(file) { const all = load(); delete all[keyOf(file)]; save(all) }

// Another tab may be sending different bytes under the same key (two folders
// zipped with equal names, sizes and dates), and one upload fed by both would
// give them one link. So only the tab holding this lock uses what is
// remembered; any other, or a browser without locks, uploads on its own.
const claim = (file) => new Promise((done) => {
  const held = navigator.locks?.request(`${STORE}|${keyOf(file)}`, { ifAvailable: true }, (lock) => lock && new Promise(done))
  held ? held.then(() => done(), () => done()) : done()
})

export class ApiError extends Error {
  constructor(status, body) { super(body.error || `http ${status}`); this.status = status; this.body = body; this.code = body.error }
}

export async function api(path, headers, body) {
  const res = await fetch(path, { method: 'POST', headers: { ...headers, 'content-type': 'application/json' }, body: JSON.stringify(body) })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new ApiError(res.status, data)
  return data
}

function putPart(url, headers, blob, onBytes, signal) {
  return new Promise((done, fail) => {
    const xhr = new XMLHttpRequest()
    xhr.open('PUT', url)
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v)
    // A line that carries nothing for 45 s is dead, even if the socket is not.
    let stall
    const alive = () => { clearTimeout(stall); stall = setTimeout(() => xhr.abort(), 45_000) }
    const stop = () => xhr.abort()
    signal.addEventListener('abort', stop, { once: true })
    const end = (fn, v) => { clearTimeout(stall); signal.removeEventListener('abort', stop); fn(v) }
    xhr.upload.onprogress = (e) => { alive(); onBytes(e.loaded) }
    xhr.onload = () => {
      let data = {}
      try { data = JSON.parse(xhr.responseText) } catch { /* an edge error page */ }
      xhr.status === 200 && data.etag ? end(done, data) : end(fail, new ApiError(xhr.status, data))
    }
    xhr.onerror = () => end(fail, new Error('network'))
    xhr.onabort = () => end(fail, signal.aborted ? new DOMException('', 'AbortError') : new Error('stalled'))
    alive()
    xhr.send(blob)
  })
}

// Two files picked from different folders can have the same name, size and
// modification time. Reuse a part only if those exact bytes were sent.
async function fingerprint(blob) {
  if (!crypto.subtle) return undefined
  const hash = await crypto.subtle.digest('SHA-256', await blob.arrayBuffer())
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
}

// begin() asks the server for an upload and may wait or ask the person first.
export async function sendFile(file, options) {
  const release = await claim(file)
  try {
    return await send(file, options, !!release)
  } catch (e) {
    if (release && e.name === 'AbortError') forget(file)
    throw e
  } finally {
    release?.()
  }
}

async function send(file, options, mine, startOver = false) {
  const { headers, begin, facts, signal, onProgress, onState } = options
  const remember = () => { if (mine) { const all = load(); all[keyOf(file)] = job; save(all) } }
  let job = mine && !startOver ? load()[keyOf(file)] : undefined
  if (!usable(job)) job = undefined
  signal.throwIfAborted()
  if (job) {
    for (const n of Object.keys(job.etags)) {
      const saved = job.hashes?.[n]
      if (!saved || saved !== await fingerprint(file.slice((n - 1) * job.partSize, n * job.partSize))) {
        job = undefined
        break
      }
      signal.throwIfAborted()
    }
  }
  const resumed = !!job
  if (!job) {
    const { id, uploadId, partSize, parts, downloadUrl, filename } = await begin()
    signal.throwIfAborted()
    job = { id, uploadId, partSize, parts, url: downloadUrl, filename, etags: {}, hashes: {}, at: Date.now() }
    remember()
  }
  const sent = {}
  const size = (n) => Math.min(job.partSize, file.size - (n - 1) * job.partSize)
  for (const n of Object.keys(job.etags)) sent[n] = size(+n)
  const report = () => onProgress(Object.values(sent).reduce((a, b) => a + b, 0))
  report()

  const stop = new AbortController()
  signal.addEventListener('abort', () => stop.abort(), { once: true })
  const todo = Array.from({ length: job.parts }, (_, i) => i + 1).filter((n) => !job.etags[n])
  const lane = async () => {
    for (let n; (n = todo.shift());) {
      const from = (n - 1) * job.partSize
      const blob = file.slice(from, from + size(n))
      const hash = await fingerprint(blob)
      for (let attempt = 1; ; attempt++) {
        try {
          stop.signal.throwIfAborted()
          const { etag } = await putPart(`/api/doc/part/${job.id}/${n}`, { 'x-upload-id': job.uploadId }, blob,
            (b) => { sent[n] = Math.min(b, size(n)); onState('sending'); report() }, stop.signal)
          stop.signal.throwIfAborted()
          job.hashes[n] = hash
          job.etags[n] = etag
          sent[n] = size(n)
          remember()
          break
        } catch (e) {
          sent[n] = 0
          if (e.name === 'AbortError' || [400, 404, 410].includes(e.status) || attempt >= TRIES) { stop.abort(); throw e }
          report()
          onState('retrying')
          await online(stop.signal)
          await sleep(Math.min(20_000, 1000 * 2 ** (attempt - 1)), stop.signal)
        }
      }
    }
  }
  try {
    const poster = facts?.poster && fetch(`/api/doc/poster/${job.id}`, { method: 'PUT', headers: { 'x-upload-id': job.uploadId }, body: facts.poster }).catch(() => undefined)
    // allSettled: the first real failure aborts the other lanes; report that one.
    const results = await Promise.allSettled(Array.from({ length: Math.min(LANES, todo.length) }, lane))
    const failed = results.filter((r) => r.status === 'rejected').map((r) => r.reason)
    if (failed.length) throw failed.find((e) => e.name !== 'AbortError') || failed[0]
    await poster
    signal.throwIfAborted()
    onState('finishing')
    const body = { id: job.id, parts: Object.entries(job.etags).map(([n, etag]) => ({ partNumber: +n, etag })), media: facts?.media }
    for (let attempt = 1; ; attempt++) {
      try {
        const done = await api('/api/doc/finalize', headers, body)
        if (mine) forget(file)
        return { ...done, url: job.url, filename: job.filename }
      } catch (e) {
        // 507 is a refusal, not a fault: the server has deleted the parts.
        if ((e instanceof ApiError && (e.status < 500 || e.status === 507)) || attempt >= 4) throw e
        await sleep(1500 * attempt, signal)
      }
    }
  } catch (e) {
    // The server no longer knows this upload: start over once. A browser may
    // refuse to forget it, so do not look for it again.
    if (resumed && [400, 404, 410].includes(e.status)) { forget(file); return send(file, options, mine, true) }
    if (mine && e.status && (e.status < 500 || e.status === 507)) forget(file)
    // Read back, because a browser may refuse to remember anything, or still
    // hold an earlier upload of this file.
    const saved = mine ? load()[keyOf(file)] : undefined
    const arrived = Object.keys(job.etags)
    e.kept = arrived.length > 0 && saved?.id === job.id && usable(saved) && arrived.every((n) => saved.hashes[n])
    throw e
  }
}
