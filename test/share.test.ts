import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index'
import { makeEnv, type MemoryR2 } from './app-fakes'

const TOKEN = 'agent-token-aaaaaaaaaaaaaaaa'
const HOUR = 3600_000
const PART = 16 * 1024 * 1024
// What real clients send when they ask for a share link.
const TAB = { accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,*/*;q=0.8', 'sec-fetch-dest': 'document' }
const OLD_TAB = { accept: TAB.accept }
const CURL = { accept: '*/*', 'user-agent': 'curl/8.7.1' }

let env: ReturnType<typeof makeEnv>
const bucket = () => env.BUCKET as unknown as MemoryR2

beforeEach(() => {
  env = makeEnv({ DOC_DAILY_COUNT: '50', DOC_DAILY_BYTES: '9000000000', MAX_TOTAL_BYTES: '9000000000' })
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(Date.parse('2026-03-02T10:00:00Z'))
})
afterEach(() => vi.useRealTimers())

function call(path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers)
  headers.set('cf-connecting-ip', '1.2.3.4')
  return worker.fetch(new Request(new URL(path, 'https://docs.example'), { ...init, headers }), env as never, { waitUntil: (p: Promise<unknown>) => p } as unknown as ExecutionContext)
}
const json = (path: string, body: unknown, headers: Record<string, string> = {}) =>
  call(path, { method: 'POST', headers: { 'content-type': 'application/json', 'x-owner-token': TOKEN, ...headers }, body: JSON.stringify(body) })

async function put(name: string, body: string | Uint8Array, type = 'application/octet-stream') {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
  const res = await call(`/upload/${encodeURIComponent(name)}`, {
    method: 'PUT', body: bytes as BodyInit, headers: { 'content-length': String(bytes.length), 'content-type': type, accept: 'application/json', 'x-owner-token': TOKEN },
  })
  expect(res.status).toBe(200)
  return await res.json() as { id: string; url: string }
}
const isPage = (res: Response) => (res.headers.get('content-type') || '').startsWith('text/html')

describe('who gets the page and who gets the file', () => {
  it.each([
    ['Chrome, Edge, Firefox or Safari tab', TAB, true],
    ['a browser without Sec-Fetch headers', OLD_TAB, true],
    ['<video src>', { accept: '*/*', 'sec-fetch-dest': 'video', range: 'bytes=0-' }, false],
    ['<video src> before its first range', { accept: '*/*', 'sec-fetch-dest': 'video' }, false],
    ['fetch() from a page', { accept: 'text/html', 'sec-fetch-dest': 'empty' }, false],
    ['a resumed download in a tab', { ...TAB, range: 'bytes=5-' }, false],
    ['curl', CURL, false],
    ['no headers at all', {}, false],
    ['Discord', { accept: 'text/html', 'user-agent': 'Mozilla/5.0 (compatible; Discordbot/2.0; +https://discordapp.com)' }, false],
    ['Telegram', { accept: '*/*', 'user-agent': 'TelegramBot (like TwitterBot)' }, false],
  ])('a video opened by %s', async (_, headers, page) => {
    const { url } = await put('clip.mp4', 'not really a video', 'video/mp4')
    const res = await call(url, { headers: headers as Record<string, string> })
    expect(isPage(res)).toBe(page)
    if (page) {
      expect(await res.text()).toContain('<video id="media" controls')
    } else {
      expect(res.headers.get('content-type')).toBe('video/mp4')
      expect(res.headers.get('content-disposition')).toMatch(/^inline/)
      expect(res.headers.get('accept-ranges')).toBe('bytes')
    }
  })

  it('sends bytes the reader already has only once, and nothing once the file is deleted', async () => {
    const { url, id } = await put('clip.mp4', '0123456789')
    const etag = (await call(url, { headers: CURL })).headers.get('etag')!
    for (const range of ['', 'bytes=0-', 'bytes=2-4']) {
      const again = await call(url, { headers: { ...CURL, ...(range && { range }), 'if-none-match': `"old", W/${etag}` } })
      expect([again.status, again.headers.get('etag'), await again.text()]).toEqual([304, etag, ''])
      expect(again.headers.get('cache-control')).toBe('private, no-cache')
      expect(again.headers.get('vary')).not.toMatch(/range/i)
    }
    const other = await call(url, { headers: { ...CURL, 'if-none-match': '"old"' } })
    expect([other.status, await other.text()]).toEqual([200, '0123456789'])
    expect(isPage(await call(url, { headers: { ...TAB, 'if-none-match': etag } }))).toBe(true)
    await bucket().delete(`meta/${id}.json`)
    expect((await call(url, { headers: { ...CURL, 'if-none-match': etag } })).status).toBe(410)
  })

  it('never answers 304 for a replaced or an expired file', async () => {
    const { url, id } = await put('notes.zip', 'first')
    const known = { ...CURL, 'if-none-match': (await call(url, { headers: CURL })).headers.get('etag')! }
    await bucket().put(`doc/${id}`, 'other') // no route does this: every upload gets its own link
    const replaced = await call(url, { headers: known })
    expect([replaced.status, await replaced.text()]).toEqual([200, 'other'])

    known['if-none-match'] = replaced.headers.get('etag')!
    expect((await call(url, { headers: known })).status).toBe(304)
    vi.setSystemTime(Date.now() + 25 * HOUR)
    const expired = await call(url, { headers: known })
    expect([expired.status, expired.headers.get('cache-control')]).toEqual([410, 'no-store'])
    expect(await expired.text()).toMatch(/^expired/)
  })

  it('serves ranges of any file, with 206, 416 and the real size', async () => {
    const { url } = await put('data.zip', '0123456789')
    const part = await call(url, { headers: { ...CURL, range: 'bytes=2-4' } })
    expect([part.status, part.headers.get('content-range'), await part.text()]).toEqual([206, 'bytes 2-4/10', '234'])
    const tail = await call(`${url}?dl=1`, { headers: { ...TAB, range: 'bytes=-3' } })
    expect([tail.status, await tail.text()]).toEqual([206, '789'])
    const past = await call(url, { headers: { ...CURL, range: 'bytes=50-' } })
    expect([past.status, past.headers.get('content-range')]).toEqual([416, 'bytes */10'])
  })

  it('gives bots the page for files they cannot embed', async () => {
    const { url } = await put('notes.md', '# Hi')
    const res = await call(url, { headers: { accept: '*/*', 'user-agent': 'Slackbot-LinkExpanding 1.0' } })
    expect(isPage(res)).toBe(true)
    expect(await res.text()).toContain('<meta property="og:title" content="notes.md">')
  })

  it('gives an agent that reads Markdown the text, not a page around it', async () => {
    const { url } = await put('notes.md', '# Hi', 'text/markdown')
    const res = await call(url, { headers: { accept: 'text/markdown, text/html, */*' } })
    expect(await res.text()).toBe('# Hi')
  })

  it('never lets a shared cache keep the page, and names every header that decides', async () => {
    const { url } = await put('clip.mp4', 'x', 'video/mp4')
    const page = await call(url, { headers: TAB })
    const bytes = await call(url, { headers: CURL })
    expect(page.headers.get('cache-control')).toContain('private')
    expect(bytes.headers.get('cache-control')).toContain('private')
    expect(bytes.headers.get('cache-control')).toContain('no-cache')
    for (const res of [page, bytes]) {
      expect(res.headers.get('vary')).toContain('Accept')
      expect(res.headers.get('vary')).toContain('Sec-Fetch-Dest')
    }
    // The player asks for an address of its own, so no cache can mix the two.
    expect(await page.text()).toContain('?raw=1')
    expect((await call(`${url}?raw=1`, { headers: TAB })).headers.get('content-type')).toBe('video/mp4')
  })

  it('names a playable type when the uploader sent none', async () => {
    const { url } = await put('memo.m4a', 'x', 'audio/x-m4a')
    const res = await call(url, { headers: CURL })
    expect(res.headers.get('content-type')).toBe('audio/mp4')
    expect(res.headers.get('content-disposition')).toMatch(/^inline/)
  })

  it('keeps old player links working', async () => {
    const { id, url } = await put('clip.mp4', 'x', 'video/mp4')
    const res = await call(`/w/${id}/clip.mp4`, { headers: TAB })
    expect([res.status, res.headers.get('location')]).toEqual([302, new URL(url).pathname])
  })

  it('shows a picture page for /i/ links and the picture to <img>', async () => {
    const webp = new Uint8Array(30)
    webp.set(new TextEncoder().encode('RIFF'), 0); webp.set(new TextEncoder().encode('WEBPVP8 '), 8)
    const { url } = await (await call('/api/upload', { method: 'POST', body: webp, headers: { 'content-type': 'image/webp' } })).json() as { url: string }
    expect(isPage(await call(url, { headers: TAB }))).toBe(true)
    const img = await call(url, { headers: { accept: 'image/avif,image/webp,*/*', 'sec-fetch-dest': 'image' } })
    expect(img.headers.get('content-type')).toBe('image/webp')
  })
})

describe('uploaded bytes stay inert', () => {
  const directives = (csp: string) => Object.fromEntries(csp.split(';').map((d) => { const [name, ...v] = d.trim().split(' '); return [name, v] }))

  it('lets a file opened directly play and download itself, and run nothing', async () => {
    const { url } = await put('clip.mp4', 'x', 'video/mp4')
    const d = directives((await call(`${url}?raw=1`, { headers: TAB })).headers.get('content-security-policy')!)
    expect(d['default-src']).toEqual(["'none'"])
    expect(d['media-src']).toContain('docs.example/d/')
    expect(d['script-src']).toBeUndefined()
    // Safari's own media page needs its scripts, so no sandbox here...
    expect(d.sandbox).toBeUndefined()
    // ...and a file that only claims to be a video still never becomes a page.
    expect((await call(`${url}?raw=1`, { headers: TAB })).headers.get('x-content-type-options')).toBe('nosniff')
  })

  it.each([['evil.html', 'text/html'], ['evil.svg', 'image/svg+xml'], ['evil.pdf', 'application/pdf'], ['evil.xhtml', 'application/xhtml+xml'], ['evil.bin', 'text/html']])(
    '%s never runs on this origin', async (name, type) => {
      const { url } = await put(name, '<script>alert(1)</script>', type)
      for (const query of ['', '?raw=1', '?dl=1']) {
        const res = await call(url + query, { headers: query ? TAB : CURL })
        const type = res.headers.get('content-type')!
        const inert = type.startsWith('text/plain') || res.headers.get('content-disposition')!.startsWith('attachment')
        expect(inert).toBe(true)
        expect(directives(res.headers.get('content-security-policy')!).sandbox).toEqual(['allow-downloads'])
        expect(res.headers.get('x-content-type-options')).toBe('nosniff')
      }
    })

  it('does not treat a raw request or an unknown destination as a preview frame', async () => {
    const { url } = await put('page.html', '<p>report</p>', 'text/html')
    expect((await call(`${url}?preview=1`, { headers: OLD_TAB })).status).toBe(302)
    const file = await call(`${url}?preview=1&raw=1`, { headers: { 'sec-fetch-dest': 'iframe' } })
    expect(file.headers.get('content-type')).toContain('text/plain')
    expect(await file.text()).toBe('<p>report</p>')
  })

  it('previews HTML only inside its page and only from an origin of its own', async () => {
    const { url } = await put('page.html', '<script>1</script>', 'text/html')
    const page = await (await call(url, { headers: TAB })).text()
    const frame = /<iframe[^>]*>/.exec(page)![0]
    expect(frame).toContain('sandbox="allow-scripts')
    expect(frame).not.toContain('allow-same-origin')
    const res = await call(`${url}?preview=1`, { headers: { ...TAB, 'sec-fetch-dest': 'iframe' } })
    expect(await res.text()).toMatch(/<\/script><script>1<\/script>$/)
    const d = directives(res.headers.get('content-security-policy')!)
    expect(d.sandbox).toContain('allow-scripts')
    expect(d.sandbox).not.toContain('allow-same-origin')
    expect(d['frame-ancestors']).toEqual(['docs.example'])
    const tab = await call(`${url}?preview=1`, { headers: TAB })
    expect([tab.status, tab.headers.get('location')]).toEqual([302, new URL(url).pathname])
  })

  it('runs only the built scripts on a page, never an uploaded one', async () => {
    const { url } = await put('a.js', 'alert(1)', 'text/javascript')
    const d = directives((await call(url, { headers: TAB })).headers.get('content-security-policy')!)
    expect(d['script-src']).toEqual(['docs.example/_a/'])
    expect(d['style-src']!.every((s) => s.startsWith("'sha256-"))).toBe(true)
  })

  it('escapes names and text that try to leave their element', async () => {
    const { url } = await put('"><img src=x>.txt', '</pre></script><script>alert(1)</script>')
    const page = await (await call(url, { headers: TAB })).text()
    expect(page).not.toContain('<img src=x>')
    expect(page).not.toContain('<script>alert')
    expect(page).toContain('&lt;/pre&gt;')
  })
})

describe('text inside the page', () => {
  it('sends a small file whole and reads it once', async () => {
    const { id, url } = await put('a.log', '\nfirst line is empty\r99%')
    bucket().gets.length = 0
    const page = await (await call(url, { headers: TAB })).text()
    expect(page).toContain('<pre id="source">\n\nfirst line is empty&#13;99%</pre>')
    expect(page).toContain('"complete":true')
    expect(bucket().gets.sort()).toEqual([`doc/${id}`, `meta/${id}.json`])
  })

  it('sends whole lines from the start of a large file', async () => {
    const { url } = await put('big.log', 'a line of text\n'.repeat(40_000))
    const page = await (await call(url, { headers: TAB })).text()
    expect(page).toContain('"complete":false')
    expect(page.length).toBeLessThan(300_000)
    expect(page).toContain('a line of text\n</pre>')
  })

  it('offers a download when a text name holds binary data, and reads UTF-16', async () => {
    const binary = await put('core.txt', new Uint8Array([1, 0, 2, 0, 3]))
    expect(await (await call(binary.url, { headers: TAB })).text()).toContain('class="card"')
    const wide = await put('ps.log', new Uint8Array([0xff, 0xfe, 0x48, 0, 0x69, 0]))
    expect(await (await call(wide.url, { headers: TAB })).text()).toContain('<pre id="source">\nHi</pre>')
  })
})

describe('text recognition', () => {
  let answer: () => void
  beforeEach(async () => {
    env.GEMINI_API_KEY = 'test'
    await bucket().put('img/abcd1234.webp', 'image')
    vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>((done) => {
      answer = () => done(Response.json({ candidates: [{ content: { parts: [{ text: 'hello' }] } }] }))
    })))
  })
  afterEach(() => vi.unstubAllGlobals())

  it('lets other requests through while Gemini is still working', async () => {
    const ocr = json('/api/ocr/abcd1234', {})
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    expect((await call('/api/usage')).status).toBe(200)
    await put('a.txt', 'x')
    answer()
    expect(await (await ocr).json()).toMatchObject({ text: 'hello', cached: false })
    expect(await (await json('/api/ocr/abcd1234', {})).json()).toMatchObject({ text: 'hello', cached: true })
  })

  it('asks Gemini once when two people want the text of one picture', async () => {
    const first = json('/api/ocr/abcd1234', {}), second = json('/api/ocr/abcd1234', {})
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    await new Promise((done) => setTimeout(done, 20))
    expect(fetch).toHaveBeenCalledOnce()
    answer()
    const answers = await Promise.all([first, second].map(async (r) => await (await r).json() as { text: string; cached: boolean }))
    expect(answers.map((a) => a.text)).toEqual(['hello', 'hello'])
    expect(answers.map((a) => a.cached).sort()).toEqual([false, true])
    expect(fetch).toHaveBeenCalledOnce()
  })

  it('lets the next person try when Gemini fails', async () => {
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    vi.mocked(fetch).mockResolvedValueOnce(new Response('busy', { status: 503 }))
    const first = json('/api/ocr/abcd1234', {}), second = json('/api/ocr/abcd1234', {})
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    answer()
    expect((await Promise.all([first, second])).map((r) => r.status).sort()).toEqual([200, 502])
  })

  it('keeps no text of a picture that was deleted meanwhile', async () => {
    const ocr = json('/api/ocr/abcd1234', {})
    await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
    expect((await call('/i/abcd1234.webp', { method: 'DELETE' })).status).toBe(200)
    // Not even for a moment: the server may stop right after writing it.
    const put = vi.spyOn(bucket(), 'put')
    answer()
    expect((await ocr).status).toBe(404)
    expect(put).not.toHaveBeenCalled()
    expect(bucket().store.has('img/abcd1234.ocr.json')).toBe(false)
  })
})

describe('links that ended', () => {
  it('does not return cached OCR after the source image has expired or disappeared', async () => {
    env.GEMINI_API_KEY = 'test'
    await bucket().put('img/abcd1234.webp', 'image')
    await bucket().put('img/abcd1234.ocr.json', '{"text":"private"}')
    vi.setSystemTime(Date.now() + 25 * HOUR)
    expect((await json('/api/ocr/abcd1234', {})).status).toBe(410)
    await bucket().delete('img/abcd1234.webp')
    expect((await json('/api/ocr/abcd1234', {})).status).toBe(404)
  })

  it('says when a file expired, also after R2 dropped it', async () => {
    const { id, url } = await put('a.txt', 'x')
    vi.setSystemTime(Date.now() + 25 * HOUR)
    for (const gone of [false, true]) {
      if (gone) { bucket().store.delete(`doc/${id}`); bucket().store.delete(`meta/${id}.json`) }
      const page = await call(url, { headers: TAB })
      expect(page.status).toBe(410)
      const html = await page.text()
      expect(html).toContain('This link has expired')
      expect(html).toContain('datetime="2026-03-03T10:00:00.000Z"')
      const text = await call(url, { headers: CURL })
      expect([text.status, await text.text()]).toEqual([410, expect.stringMatching(/^expired\n.*3 Mar 2026, 10:00 UTC/)])
    }
  })

  it('says when a file was deleted', async () => {
    const { id, url } = await put('a.txt', 'x')
    vi.setSystemTime(Date.now() + HOUR)
    await json('/api/delete', { id })
    const res = await call(url, { headers: { accept: 'application/json' } })
    expect([res.status, await res.json()]).toEqual([410, { error: 'deleted', at: Date.parse('2026-03-02T11:00:00Z'), hint: expect.stringContaining('2 Mar 2026, 11:00 UTC') }])
  })

  it('does not guess about an unknown or broken link', async () => {
    const unknown = await call('/d/abcdefgh12345678/a.txt', { headers: TAB })
    expect([unknown.status, isPage(unknown)]).toEqual([404, true])
    expect(await unknown.text()).toContain('No file here')
    expect((await call('/d/!!/a.txt', { headers: CURL })).status).toBe(400)
  })

  it('does not expose the ledger behind it', async () => {
    const { id } = await put('a.txt', 'x')
    expect((await call(`/internal/gone/${id}`)).status).toBe(404)
  })
})

describe('upload in parts', () => {
  const size = PART + 5
  const file = new Uint8Array(size).fill(7)
  async function begin(name = 'big.mp4') {
    return await (await json('/api/doc/multipart', { filename: name, size, contentType: 'video/mp4' })).json() as { id: string; uploadId: string; partSize: number; parts: number; downloadUrl: string }
  }
  const part = (id: string, uploadId: string, n: number, bytes: Uint8Array) =>
    call(`/api/doc/part/${id}/${n}`, { method: 'PUT', body: bytes as BodyInit, headers: { 'x-upload-id': uploadId, 'content-length': String(bytes.length) } })

  it('bounds upload control data before parsing or creating anything', async () => {
    expect((await json('/api/doc/multipart', { size: 1.5 })).status).toBe(400)
    expect((await json('/api/doc/multipart', { size: 1, contentType: 'x'.repeat(257) })).status).toBe(400)
    expect((await json('/api/doc/multipart', { size: 1, filename: 'x'.repeat(256 * 1024) })).status).toBe(413)
    // The longest list a 5 GB upload sends gets past the limit, to a real answer.
    const parts = Array.from({ length: 299 }, (_, i) => ({ partNumber: i + 1, etag: 'x'.repeat(500) }))
    expect((await json('/api/doc/finalize', { id: 'A'.repeat(16), parts })).status).toBe(404)
    expect(bucket().open.size).toBe(0)
  })

  it('joins the parts, charges once, and survives a repeated finalize', async () => {
    const up = await begin()
    expect([up.partSize, up.parts]).toEqual([PART, 2])
    expect((await call(up.downloadUrl, { headers: CURL })).status).toBe(404)
    // Out of order, and one part twice, as a retry would.
    const etags = []
    for (const [n, bytes] of [[2, file.subarray(PART)], [1, file.subarray(0, PART)], [1, file.subarray(0, PART)]] as const) {
      const res = await part(up.id, up.uploadId, n, bytes)
      expect(res.status).toBe(200)
      etags[n] = await res.json()
    }
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1])
    expect((await call(`/api/doc/poster/${up.id}`, { method: 'PUT', body: jpeg, headers: { 'x-upload-id': up.uploadId, 'content-length': '5' } })).status).toBe(200)
    expect((await call(`/p/${up.id}.jpg`)).status).toBe(404)
    const body = { id: up.id, parts: [etags[2], etags[1]], media: { width: 1920, height: 1080, duration: 3 } }
    for (let i = 0; i < 2; i++) expect(await (await json('/api/doc/finalize', body)).json()).toMatchObject({ size, finalized: true })
    const usage = await (await call('/api/usage')).json() as { daily: { count: number; bytes: number }; storage: { used: number } }
    expect([usage.daily.count, usage.daily.bytes, usage.storage.used]).toEqual([1, size, size])
    const page = await (await call(up.downloadUrl, { headers: TAB })).text()
    expect(page).toContain(`poster="/p/${up.id}.jpg"`)
    expect(page).toContain('width="1920" height="1080"')
    expect(page).toContain(`<meta property="og:image" content="https://docs.example/p/${up.id}.jpg">`)
    expect((await call(`/p/${up.id}.jpg`)).status).toBe(200)
    vi.setSystemTime(Date.now() + 25 * HOUR)
    expect((await call(`/p/${up.id}.jpg`)).status).toBe(404)
    await json('/api/delete', { id: up.id })
    expect([...bucket().store.keys()]).toEqual([])
  })

  it('refuses parts of the wrong size, number or upload', async () => {
    const up = await begin()
    expect((await part(up.id, up.uploadId, 1, file.subarray(0, 100))).status).toBe(400)
    expect((await part(up.id, up.uploadId, 3, file.subarray(PART))).status).toBe(400)
    expect((await part(up.id, 'someone-else', 2, file.subarray(PART))).status).toBe(404)
    expect((await json('/api/doc/finalize', { id: up.id, parts: [{ partNumber: 1, etag: 'etag-1' }] })).status).toBe(400)
  })

  it('says that an upload is gone when R2 has dropped its parts', async () => {
    const up = await begin()
    expect((await part(up.id, up.uploadId, 1, file.subarray(0, PART))).status).toBe(200)
    bucket().open.delete(up.uploadId)
    const res = await part(up.id, up.uploadId, 2, file.subarray(PART))
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchObject({ error: 'not_found' })
  })

  it('rejects expired parts and posters before writing either', async () => {
    const up = await begin()
    vi.setSystemTime(Date.now() + 25 * HOUR)
    expect((await part(up.id, up.uploadId, 2, file.subarray(PART))).status).toBe(410)
    const res = await call(`/api/doc/poster/${up.id}`, { method: 'PUT', body: new Uint8Array([255, 216, 255]), headers: { 'x-upload-id': up.uploadId } })
    expect(res.status).toBe(410)
    expect(bucket().open.get(up.uploadId)?.parts.size).toBe(0)
  })

  it.each([
    ['storage', 507, 'storage_full', () => { env.MAX_TOTAL_BYTES = String(size - 1) }, () => { env.MAX_TOTAL_BYTES = '9000000000' }],
    ['the day', 429, 'daily_bytes', () => { env.DOC_DAILY_BYTES = String(size - 1) }, () => { env.DOC_DAILY_BYTES = '9000000000' }],
  ])('ends an upload for good when %s is full at the end', async (_cap, status, error, fill, free) => {
    const up = await begin()
    for (const [n, bytes] of [[1, file.subarray(0, PART)], [2, file.subarray(PART)]] as const) await part(up.id, up.uploadId, n, bytes)
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1])
    await call(`/api/doc/poster/${up.id}`, { method: 'PUT', body: jpeg, headers: { 'x-upload-id': up.uploadId, 'content-length': '5' } })
    const finalize = () => json('/api/doc/finalize', { id: up.id, parts: [1, 2].map((n) => ({ partNumber: n, etag: `etag-${n}` })) })
    fill()
    const refused = await finalize()
    expect(refused.status).toBe(status)
    expect(await refused.json()).toMatchObject({ error })
    expect(bucket().open.size).toBe(0)
    expect([...bucket().store.keys()]).toEqual([])
    // Whether there is room again or not, the answer stays the same.
    expect((await finalize()).status).toBe(404)
    free()
    expect((await finalize()).status).toBe(404)
    expect((await part(up.id, up.uploadId, 1, file.subarray(0, PART))).status).toBe(404)
    expect(await (await call('/api/usage')).json()).toMatchObject({ daily: { count: 0, bytes: 0 }, storage: { used: 0 } })
  })

  it('says not found, and charges nothing, when the parts are gone but the record is not', async () => {
    const up = await begin()
    await bucket().resumeMultipartUpload(`doc/${up.id}`, up.uploadId).abort()
    const finalize = () => json('/api/doc/finalize', { id: up.id, parts: [1, 2].map((n) => ({ partNumber: n, etag: `etag-${n}` })) })
    expect((await finalize()).status).toBe(404)
    expect((await finalize()).status).toBe(404)
    expect([...bucket().store.keys()]).toEqual([])
    expect(await (await call('/api/usage')).json()).toMatchObject({ daily: { count: 0, bytes: 0 }, storage: { used: 0 } })
  })

  it('never shows the upload secret', async () => {
    const up = await begin()
    expect(await (await call(`/api/info/${up.id}`)).text()).not.toContain(up.uploadId)
  })
})

describe('one link for several files', () => {
  it('counts the manifest against storage and refuses expired members', async () => {
    const a = await put('a.log', 'x')
    vi.setSystemTime(Date.now() + HOUR)
    const b = await put('b.log', 'y')
    const ids = [a.id, b.id]
    env.MAX_TOTAL_BYTES = '2'
    expect((await json('/api/collection', { ids })).status).toBe(507)
    expect(bucket().store.size).toBe(4)
    env.MAX_TOTAL_BYTES = '10000'
    const c = await (await json('/api/collection', { ids })).json() as { id: string; url: string }
    expect(await (await call(`${c.url}?raw=1`, { headers: TAB })).json()).toMatchObject({ files: [{ id: a.id }, { id: b.id }] })
    vi.setSystemTime(Date.now() + 23 * HOUR)
    expect((await call(c.url)).status).toBe(410)
    expect(await (await call(`/api/info/${c.id}`)).text()).not.toContain(b.id)
    expect((await json('/api/collection', { ids })).status).toBe(404)
  })

  it('lists the files to people and programs, and costs no daily upload', async () => {
    const a = await put('a.png', 'x', 'image/png'), b = await put('b.log', 'y')
    const c = await (await json('/api/collection', { ids: [a.id, b.id] })).json() as { url: string }
    const page = await (await call(c.url, { headers: TAB })).text()
    expect(page).toContain('2 files')
    expect(page).toContain(`href="${new URL(b.url).pathname}"`)
    const list = await (await call(c.url, { headers: CURL })).json() as { files: Array<{ url: string }> }
    expect(list.files.map((f) => f.url)).toEqual([a.url, b.url])
    const usage = await (await call('/api/usage')).json() as { daily: { count: number } }
    expect(usage.daily.count).toBe(2)
  })

  it('is not fooled by a file that claims to be a list', async () => {
    const fake = await put('x.json', '{"files":[]}', 'application/vnd.docshare.collection+json')
    expect(isPage(await call(fake.url, { headers: TAB }))).toBe(true)
    expect((await call(`/c/${fake.id}`, { headers: TAB })).headers.get('location')).toBe(new URL(fake.url).pathname)
  })

  it('refuses ids that are not finished uploads', async () => {
    const a = await put('a.txt', 'x')
    const res = await json('/api/collection', { ids: [a.id, 'abcdefgh12345678'] })
    expect([res.status, await res.json()]).toEqual([404, expect.objectContaining({ missing: ['abcdefgh12345678'] })])
  })

  describe('taken down', () => {
    const state = async () => ({
      keys: [...bucket().store.keys()].sort(),
      usage: await (await call('/api/usage')).json() as { daily: { count: number; bytes: number }; storage: { used: number } },
    })
    const group = async (ids: string[], headers: Record<string, string> = {}) =>
      await (await json('/api/collection', { ids }, headers)).json() as { id: string; url: string }
    async function picture() {
      const res = await call('/api/upload', { method: 'POST', body: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]) as BodyInit, headers: { 'content-type': 'image/png', 'x-owner-token': TOKEN } })
      expect(res.status).toBe(200)
      const { id } = await res.json() as { id: string }
      await bucket().put(`img/${id}.ocr.json`, '{}')
      return id
    }

    it.each([
      ['by its id', (c: { id: string }) => json('/api/delete', { id: c.id })],
      ['by its URL, from someone who only has the link', (c: { url: string }) => call(c.url, { method: 'DELETE' })],
    ])('takes its files along %s', async (_, remove) => {
      const other = await put('other.log', 'stays')
      const before = await state()
      const a = await put('a.log', 'xx'), b = await put('b.log', 'y'), c = await picture()
      const link = await group([a.id, b.id, c])
      const res = await remove(link)
      expect([res.status, await res.json()]).toEqual([200, { deleted: true, id: link.id, kind: 'doc', files: 3, fileIds: [a.id, b.id, c] }])
      for (const url of [link.url, a.url, b.url]) expect((await call(url, { headers: CURL })).status).toBe(410)
      expect((await remove(link)).status).toBe(404)
      expect((await call(other.url, { headers: CURL })).status).toBe(200)
      expect((await state()).keys).toEqual(before.keys)
      await json('/api/delete', { id: other.id })
      expect((await state()).usage).toMatchObject({ daily: { count: 0, bytes: 0 }, storage: { used: 0 } })
    })

    it.each([
      ['the owner', TOKEN, (url: string) => `also in ${url}`],
      ['someone who only has the link', 'someone-else-bbbbbbbbbbbb', () => 'also in another link'],
    ])('leaves a file online that another link of the owner shows, and tells %s', async (_, token, reason) => {
      const a = await put('a.log', 'x'), b = await put('b.log', 'y'), c = await put('c.log', 'z')
      const link = await group([a.id, b.id]), second = await group([a.id, c.id])
      // The same file in a link of somebody else is no reason to keep it.
      await group([b.id, c.id], { 'x-owner-token': 'someone-else-bbbbbbbbbbbb' })
      const res = await json('/api/delete', { id: link.id }, { 'x-owner-token': token })
      expect([res.status, await res.json()]).toEqual([409, expect.objectContaining({
        error: 'files_still_online', files: 1, fileIds: [b.id], stillOnline: [{ id: a.id, filename: 'a.log', url: a.url, reason: reason(second.url) }],
      })])
      expect((await call(link.url, { headers: CURL })).status).toBe(410)
      expect((await call(a.url, { headers: CURL })).status).toBe(200)
      // Now it is in no other link.
      expect(await (await json('/api/delete', { id: second.id })).json()).toMatchObject({ deleted: true, files: 2 })
      expect((await call(a.url, { headers: CURL })).status).toBe(410)
    })

    it('takes a file along that only an expired link shows as well', async () => {
      const old = await put('old.log', 'x')
      vi.setSystemTime(Date.now() + 20 * HOUR)
      const a = await put('a.log', 'x'), b = await put('b.log', 'y')
      await group([old.id, a.id])
      const link = await group([a.id, b.id])
      vi.setSystemTime(Date.now() + 5 * HOUR)
      expect(await (await json('/api/delete', { id: link.id })).json()).toMatchObject({ deleted: true, files: 2 })
    })

    it('deletes only itself once it has expired', async () => {
      const old = await put('old.log', 'x')
      vi.setSystemTime(Date.now() + 20 * HOUR)
      const fresh = await put('fresh.log', 'y')
      const mine = await group([old.id, fresh.id]), again = await group([old.id, fresh.id])
      vi.setSystemTime(Date.now() + 5 * HOUR)
      const res = await json('/api/delete', { id: mine.id })
      expect([res.status, await res.json()]).toEqual([409, expect.objectContaining({
        files: 0, stillOnline: [{ id: fresh.id, filename: 'fresh.log', url: fresh.url, reason: 'this link had expired, the file has not' }],
      })])
      // An expired link must not lead anybody else to the file.
      const other = await call(again.url, { method: 'DELETE' })
      expect([other.status, await other.json()]).toEqual([200, { deleted: true, id: again.id, kind: 'doc', files: 0, fileIds: [] }])
      expect((await call(fresh.url, { headers: CURL })).status).toBe(200)
      expect((await state()).keys.filter((key) => key.startsWith('meta/'))).toHaveLength(2)
    })

    it('leaves the files of others online and names them', async () => {
      const a = await put('a.log', 'x')
      const res = await call('/upload/their%20b.log', { method: 'PUT', body: 'y', headers: { 'content-length': '1', accept: 'application/json', 'x-owner-token': 'someone-else-bbbbbbbbbbbb' } })
      const b = await res.json() as { id: string; url: string }
      const link = await group([a.id, b.id])
      const answer = await json('/api/delete', { id: link.id })
      expect([answer.status, await answer.json()]).toEqual([409, expect.objectContaining({
        error: 'files_still_online', files: 1, fileIds: [a.id], stillOnline: [{ id: b.id, filename: 'their b.log', url: b.url, reason: 'not uploaded with the token of this link' }],
      })])
      expect((await call(link.url, { headers: CURL })).status).toBe(410)
      expect((await call(a.url, { headers: CURL })).status).toBe(410)
      expect((await call(b.url, { headers: CURL })).status).toBe(200)
    })

    it('keeps the link when a file could not be deleted, and finishes the next time', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {})
      const a = await put('a.log', 'x'), b = await put('b.log', 'y'), c = await put('c.log', 'z')
      const link = await group([a.id, b.id, c.id])
      const real = bucket().delete.bind(bucket())
      const broken = vi.spyOn(bucket(), 'delete').mockImplementation(async (key) => {
        if (key === `meta/${b.id}.json`) throw new Error('storage is away')
        return real(key)
      })
      const first = await json('/api/delete', { id: link.id })
      expect([first.status, await first.json()]).toEqual([500, expect.objectContaining({
        error: 'delete_incomplete', files: 2, stillOnline: [{ id: b.id, filename: 'b.log', url: b.url, reason: 'could not be deleted' }],
      })])
      broken.mockRestore()
      expect(await (await json('/api/delete', { id: link.id })).json()).toMatchObject({ deleted: true, files: 1 })
      const { keys, usage } = await state()
      expect([keys, usage.storage.used, usage.daily.count]).toEqual([[], 0, 0])
    })

    it('goes without its files when it only makes room for them', async () => {
      const a = await put('a.log', 'x'), b = await put('b.log', 'y')
      const link = await group([a.id, b.id])
      env.MAX_TOTAL_BYTES = String((await state()).usage.storage.used)
      const res = await json('/api/doc/multipart', { filename: 'c.log', size: 5, makeRoom: true, keep: [a.id, b.id] })
      expect(res.status).toBe(200)
      expect((await call(link.url, { headers: CURL })).status).toBe(410)
      expect((await call(a.url, { headers: CURL })).status).toBe(200)
    })
  })
})
