// Sends one file in parts. A part that fails is sent again; a tab that closes
// mid-upload can continue when the same file is picked again, because the parts
// already sent are remembered in this browser.
const STORE = 'docshare.unfinished'
const LANES = 3
const TRIES = 6

const sleep = (ms, signal) => new Promise((done, fail) => {
  const t = setTimeout(done, ms)
  signal?.addEventListener('abort', () => { clearTimeout(t); fail(new DOMException('', 'AbortError')) }, { once: true })
})
const online = () => navigator.onLine === false ? new Promise((done) => addEventListener('online', done, { once: true })) : undefined

const load = () => { try { return JSON.parse(localStorage.getItem(STORE) || '{}') } catch { return {} } }
const save = (all) => { try { localStorage.setItem(STORE, JSON.stringify(all)) } catch { /* resuming is a convenience */ } }
const keyOf = (file) => `${file.name}|${file.size}|${file.lastModified}`
export function forget(file) { const all = load(); delete all[keyOf(file)]; save(all) }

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

// begin() asks the server for an upload and may wait or ask the person first.
export async function sendFile(file, { headers, begin, facts, signal, onProgress, onState }) {
  let all = load()
  let job = all[keyOf(file)]
  if (job && Date.now() - job.at > 20 * 3600 * 1000) job = undefined
  const resumed = !!job
  if (!job) {
    const { id, uploadId, partSize, parts, downloadUrl, filename } = await begin()
    job = { id, uploadId, partSize, parts, url: downloadUrl, filename, etags: {}, at: Date.now() }
    all = load(); all[keyOf(file)] = job; save(all)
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
      for (let attempt = 1; ; attempt++) {
        try {
          const from = (n - 1) * job.partSize
          const { etag } = await putPart(`/api/doc/part/${job.id}/${n}`, { 'x-upload-id': job.uploadId }, file.slice(from, from + size(n)),
            (b) => { sent[n] = Math.min(b, size(n)); onState('sending'); report() }, stop.signal)
          job.etags[n] = etag
          sent[n] = size(n)
          all = load(); all[keyOf(file)] = job; save(all)
          break
        } catch (e) {
          sent[n] = 0
          if (e.name === 'AbortError' || e.status === 404 || e.status === 400 || attempt >= TRIES) { stop.abort(); throw e }
          report()
          onState('retrying')
          await online()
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
    onState('finishing')
    const body = { id: job.id, parts: Object.entries(job.etags).map(([n, etag]) => ({ partNumber: +n, etag })), media: facts?.media }
    for (let attempt = 1; ; attempt++) {
      try {
        const done = await api('/api/doc/finalize', headers, body)
        forget(file)
        return { ...done, url: job.url, filename: job.filename }
      } catch (e) {
        if ((e instanceof ApiError && e.status < 500) || attempt >= 4) throw e
        await sleep(1500 * attempt, signal)
      }
    }
  } catch (e) {
    // The server no longer knows this upload: start over once.
    if (resumed && (e.status === 404 || e.status === 400)) { forget(file); return sendFile(file, { headers, begin, facts, signal, onProgress, onState }) }
    if (e.status && e.status < 500) forget(file)
    throw e
  }
}
