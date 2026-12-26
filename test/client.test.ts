// The parts of the page script that only compute: parsers and formatters.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { fmtBytes, kindLabel, kindOf, timeLeft } from '../src/kind'
// @ts-expect-error plain JavaScript, bundled by scripts/build.mjs
import { ansiLines, stripAnsi } from '../client/view/ansi.js'
// @ts-expect-error see above
import { parseDiff } from '../client/view/diff.js'
// @ts-expect-error see above
import { highlightLines } from '../client/view/highlight.js'
// @ts-expect-error see above
import { parseTable, separatorOf } from '../client/view/table.js'
// @ts-expect-error see above
import { encodeImage, toPngBlob } from '../client/up/images.js'
// @ts-expect-error see above
import { sendFile } from '../client/up/send.js'
// @ts-expect-error see above
import { zipFolder } from '../client/up/zip.js'
// @ts-expect-error see above
import { Lines } from '../client/view/lines.js'
// @ts-expect-error see above
import { extract } from '../client/view/zip.js'

vi.mock('../client/view/media.js', () => ({ download: vi.fn() }))

// The browser's locks, as far as the upload uses them.
beforeEach(() => {
  const held = new Set<string>()
  vi.stubGlobal('navigator', { locks: { async request(name: string, _options: unknown, use: (lock: object | null) => unknown) {
    if (held.has(name)) return use(null)
    held.add(name)
    try { return await use({}) } finally { held.delete(name) }
  } } })
})
afterEach(() => { vi.unstubAllGlobals() })

it('restarts rather than combining parts when the selected file changed under the same name and timestamp', async () => {
  const file = new File(['new'], 'clip.mp4', { lastModified: 1 })
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('old'))
  const job = { at: Date.now(), partSize: 3, parts: 1, etags: { 1: 'old' }, hashes: { 1: btoa(String.fromCharCode(...new Uint8Array(hash))) } }
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ 'clip.mp4|3|1': job }) })
  const begin = vi.fn(async () => { throw new Error('new upload') })
  try {
    await expect(sendFile(file, { begin, signal: new AbortController().signal })).rejects.toThrow('new upload')
    expect(begin).toHaveBeenCalledOnce()
  } finally { vi.unstubAllGlobals() }
})

it('takes a full storage at the end as final and forgets the upload', async () => {
  const file = new File(['new'], 'clip.mp4', { lastModified: 1 })
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('new'))
  const job = { id: 'a', at: Date.now(), partSize: 3, parts: 1, etags: { 1: 'x' }, hashes: { 1: btoa(String.fromCharCode(...new Uint8Array(hash))) } }
  let saved = JSON.stringify({ 'clip.mp4|3|1': job })
  vi.stubGlobal('localStorage', { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value } })
  const finalize = vi.fn(async () => Response.json({ error: 'storage_full' }, { status: 507 }))
  vi.stubGlobal('fetch', finalize)
  try {
    await expect(sendFile(file, { begin: vi.fn(), signal: new AbortController().signal, onProgress: () => {}, onState: () => {} }))
      .rejects.toMatchObject({ status: 507, code: 'storage_full' })
    expect(finalize).toHaveBeenCalledOnce()
    expect(saved).toBe('{}')
  } finally { vi.unstubAllGlobals() }
})

it('starts over only once when the browser cannot forget an upload the server has dropped', async () => {
  const file = new File(['abcdef'], 'clip.mp4', { lastModified: 1 })
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('abc'))
  const job = { id: 'old', at: Date.now(), partSize: 3, parts: 2, etags: { 1: 'x' }, hashes: { 1: btoa(String.fromCharCode(...new Uint8Array(hash))) } }
  vi.stubGlobal('localStorage', { getItem: () => JSON.stringify({ 'clip.mp4|6|1': job }), setItem: () => { throw new Error('quota') } })
  const sent: string[] = []
  vi.stubGlobal('XMLHttpRequest', class {
    upload = {}; status = 404; responseText = '{"error":"not_found"}'
    onload = () => {}
    open(_method: string, url: string) { sent.push(url) }
    setRequestHeader() {}
    send() { if (sent.length > 5) throw new Error('endless'); this.onload() }
  })
  const begin = vi.fn(async () => ({ id: 'new', uploadId: 'u', partSize: 6, parts: 1 }))
  await expect(sendFile(file, { begin, signal: new AbortController().signal, onProgress: () => {}, onState: () => {} })).rejects.toMatchObject({ status: 404 })
  expect(sent).toEqual(['/api/doc/part/old/2', '/api/doc/part/new/1'])
  expect(begin).toHaveBeenCalledOnce()
})

it('says that parts are kept only when a next attempt will find them', async () => {
  const file = new File(['abcdef'], 'clip.mp4', { lastModified: 1 })
  let saved = '{}', remembers = true, afterPart1 = () => {}
  vi.stubGlobal('localStorage', { getItem: () => saved, setItem: (_key: string, value: string) => { if (!remembers) throw new Error('quota'); saved = value } })
  vi.stubGlobal('setTimeout', (done: () => void) => { queueMicrotask(done); return 0 })
  // Part 1 arrives; the line is dead for part 2.
  vi.stubGlobal('XMLHttpRequest', class {
    upload = {}; url = ''; status = 200; responseText = '{"etag":"x"}'
    onload() {} onerror() {} setRequestHeader() {} abort() {}
    open(_method: string, url: string) { this.url = url }
    send() { if (this.url.endsWith('/1')) { this.onload(); afterPart1() } else this.onerror() }
  })
  const send = () => sendFile(file, { begin: async () => ({ id: 'a', uploadId: 'u', partSize: 3, parts: 2 }), signal: new AbortController().signal, onProgress: () => {}, onState: () => {} })
  try {
    await expect(send()).rejects.toMatchObject({ message: 'network', kept: true })
    saved = '{}'
    remembers = false
    await expect(send()).rejects.toMatchObject({ message: 'network', kept: false })
    // What is remembered belongs to an older upload that has ended.
    saved = JSON.stringify({ 'clip.mp4|6|1': { id: 'old', at: Date.now() - 30 * 3600_000, partSize: 3, parts: 2, etags: { 1: 'x' }, hashes: { 1: 'h' } } })
    await expect(send()).rejects.toMatchObject({ message: 'network', kept: false })
    saved = '{}'
    remembers = true
    // The device slept for a day between the two parts.
    vi.useFakeTimers({ toFake: ['Date'] })
    afterPart1 = () => vi.setSystemTime(Date.now() + 21 * 3600_000)
    await expect(send()).rejects.toMatchObject({ message: 'network', kept: false })
  } finally { vi.useRealTimers(); vi.unstubAllGlobals() }
})

it('gives two tabs their own uploads when different files look the same', async () => {
  let saved = '{}'
  vi.stubGlobal('localStorage', { getItem: () => saved, setItem: (_key: string, value: string) => { saved = value } })
  const parts: Array<{ url: string; blob: Blob; arrive: () => void }> = []
  vi.stubGlobal('XMLHttpRequest', class {
    upload = {}; url = ''; status = 200; responseText = '{"etag":"x"}'
    onload() {} setRequestHeader() {} abort() {}
    open(_method: string, url: string) { this.url = url }
    send(blob: Blob) { parts.push({ url: this.url, blob, arrive: () => this.onload() }) }
  })
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) => Response.json({ id: JSON.parse(init.body).id }))
  const tab = (text: string, id: string) => sendFile(new File([text], 'trip.zip', { lastModified: 1 }), {
    begin: async () => ({ id, uploadId: id, partSize: 3, parts: 1, downloadUrl: `/d/${id}` }),
    signal: new AbortController().signal, onProgress: () => {}, onState: () => {},
  })
  const first = tab('sun', 'a')
  await vi.waitFor(() => expect(parts).toHaveLength(1))
  const second = tab('sea', 'b')
  await vi.waitFor(() => expect(parts).toHaveLength(2))
  expect(await Promise.all(parts.map(async (p) => [p.url, await p.blob.text()]))).toEqual([['/api/doc/part/a/1', 'sun'], ['/api/doc/part/b/1', 'sea']])
  // The second tab is done first and leaves what the first one remembers alone.
  parts[1].arrive()
  expect(await second).toMatchObject({ id: 'b', url: '/d/b' })
  expect(JSON.parse(saved)['trip.zip|3|1'].id).toBe('a')
  parts[0].arrive()
  expect(await first).toMatchObject({ id: 'a', url: '/d/a' })
  expect(saved).toBe('{}')
})

it('zips an unchanged folder into the same file every time', async () => {
  const folder = { name: 'trip', dirs: ['trip/empty/'], files: [
    { path: 'trip/a.txt', file: new File(['a'.repeat(500)], 'a.txt', { lastModified: Date.parse('2026-05-01T10:00:00Z') }) },
    { path: 'trip/b.jpg', file: new File(['b'], 'b.jpg', { lastModified: Date.parse('2026-06-01T10:00:00Z') }) },
  ] }
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-26T10:00:00Z') })
  try {
    const first = await zipFolder(folder, 1e6, () => {})
    vi.setSystemTime(Date.parse('2026-12-26T10:05:00Z'))
    const second = await zipFolder(folder, 1e6, () => {})
    expect(second.lastModified).toBe(first.lastModified)
    expect(second.lastModified).toBe(Date.parse('2026-06-01T10:00:00Z'))
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(new Uint8Array(await first.arrayBuffer()))
  } finally { vi.useRealTimers() }
})

it('does not upload when cancelled while waiting for admission', async () => {
  const stop = new AbortController()
  const begin = async () => { stop.abort(); return { id: 'cancelled', parts: 1 } }
  await expect(sendFile(new File(['x'], 'a.txt'), { begin, signal: stop.signal })).rejects.toMatchObject({ name: 'AbortError' })
})

it('caps log search results even on a single long line', () => {
  const view = { plain: ['x'.repeat(100_000)], paint: () => {} }
  expect(Lines.prototype.search.call(view, 'x')).toBe(50_000)
})

it('loads each part of a large log once, also when the filter is used meanwhile', async () => {
  class Node extends EventTarget {
    style = { setProperty() {} }
    children: Node[] = []
    disabled = false
    append(...nodes: Node[]) { this.children.push(...nodes) }
    replaceChildren(...nodes: Node[]) { this.children = nodes }
    setAttribute() {}
  }
  vi.stubGlobal('document', { createElement: () => new Node() })
  vi.stubGlobal('scrollY', 0)
  vi.stubGlobal('scrollTo', () => {})
  const answers: Array<() => void> = []
  vi.stubGlobal('fetch', vi.fn(() => new Promise((done) => answers.push(() => done(new Response('three\nfour\n', { status: 206 }))))))
  const raw = ['one', 'two', 'last']
  const root = new Node()
  const view = Object.assign(Object.create(Lines.prototype), {
    cfg: { path: '/d/a/a.log' }, raw, plain: raw, rows: null, breakAt: 2, next: 100, end: { from: 111 },
    root, near: { disconnect() {}, observe() {} }, seen: new Set(), fill() {}, paint() {},
  })
  const press = () => {
    const more = root.children[1].children[1]
    if (!more.disabled) more.dispatchEvent(new Event('click'))
  }
  view.layout()
  press()
  view.rows = [0]
  view.layout()
  view.rows = null
  view.layout()
  press()
  for (const answer of answers) answer()
  await vi.waitFor(() => expect(view.end).toBe(null))
  await new Promise((done) => setTimeout(done, 20))
  expect(raw).toEqual(['one', 'two', 'three', 'four', 'last'])
  expect(fetch).toHaveBeenCalledOnce()
})

it('refuses a zip entry that expands past its declared size or asks for bytes outside the archive', async () => {
  const head = new Uint8Array(30)
  head.set([80, 75, 3, 4])
  const packed = new Uint8Array([0x73, 0x74, 0x04, 0x00]) // raw deflate of AA
  const cfg = { path: '/a.zip', size: 34 }
  const entry = { method: 8, offset: 0, size: 1, packed: 4 }
  const fetchPart = vi.fn(async (_url: string, opts: { headers: { range: string } }) => new Response(opts.headers.range === 'bytes=0-29' ? head : packed, { status: 206 }))
  vi.stubGlobal('fetch', fetchPart)
  try {
    await expect(extract(cfg, entry)).rejects.toThrow('bad zip size')
    expect(await (await extract(cfg, { ...entry, size: 2 })).text()).toBe('AA')
    await expect(extract(cfg, { ...entry, offset: 20 })).rejects.toThrow('bad zip range')
    expect(fetchPart).toHaveBeenCalledTimes(4)
  } finally { vi.unstubAllGlobals() }
})

describe('kindOf', () => {
  it('labels filenames that match inherited object properties', () => {
    expect(kindLabel('x.constructor', 'file')).toBe('File')
    expect(kindLabel('x.__proto__', 'file')).toBe('File')
  })
  it.each([
    ['clip.mp4', 'application/octet-stream', 'video'], ['x.bin', 'video/webm', 'video'], ['main.ts', 'video/mp2t', 'text'], ['Dockerfile', '', 'text'],
    ['a.svg', 'image/svg+xml', 'image'], ['a.apk', '', 'zip'], ['a.PDF', '', 'pdf'], ['noext', 'text/plain', 'text'], ['x.bin', 'application/octet-stream', 'file'], ['a.jsonl', '', 'text'],
  ])('%s (%s) is %s', (name, type, kind) => expect(kindOf(name, type)).toBe(kind))
  it('names kinds in words', () => {
    expect(kindLabel('a.mp4', 'video')).toBe('MP4 video')
    expect(kindLabel('app.apk', 'zip')).toBe('Android app')
    expect(kindLabel('LICENSE', 'file')).toBe('File')
  })
})

it('says how long is left in words', () => {
  const m = 60_000
  expect([0.5, 1, 89, 95, 23.7 * 60, 24 * 60].map((n) => timeLeft(n * m, 0))).toEqual(
    ['less than a minute left', '1 minute left', '89 minutes left', '2 hours left', '24 hours left', '24 hours left'])
  expect(timeLeft(0, 5)).toBe('expired')
  expect([fmtBytes(900), fmtBytes(5e6), fmtBytes(3e9)]).toEqual(['900 B', '4.8 MB', '2.79 GB'])
})

describe('terminal colours', () => {
  it('carries a style across lines, escapes text and drops other sequences', () => {
    expect(ansiLines(['\x1b[1;31mfail <b>', 'still\x1b[0m ok\x1b[2K'])).toEqual(
      ['<span class="a1 f1">fail &lt;b&gt;</span>', '<span class="a1 f1">still</span> ok'])
    expect(stripAnsi('\x1b[32mok\x1b[0m \x1b]8;;http://x\x07link\x1b]8;;\x07')).toBe('ok link')
  })
  it('maps 256 and RGB colours to the page palette', () => {
    expect(ansiLines(['\x1b[38;5;196mred\x1b[0m \x1b[38;2;30;200;40mgreen'])).toEqual(['<span class="f1">red</span> <span class="f2">green</span>'])
  })
})

it('highlighted lines each stand alone', () => {
  const lines = highlightLines('/* one\n two <x> */\nconst a = 1', 'ts') as string[]
  expect(lines).toHaveLength(3)
  for (const l of lines) expect((l.match(/<span/g) || []).length).toBe((l.match(/<\/span>/g) || []).length)
  expect(lines[1]).toContain('&lt;x&gt;')
})

describe('tables', () => {
  it('reads quotes, line breaks inside a cell and both line ends', () => {
    expect(parseTable('a,b\r\n"x, ""y""","1\n2"\n\nlast,', ',')).toEqual([['a', 'b'], ['x, "y"', '1\n2'], ['last', '']])
  })
  it('finds the separator', () => {
    expect([separatorOf('a;b;c\n1,5;2;3', 'csv'), separatorOf('a,b', 'csv'), separatorOf('a,b', 'tsv')]).toEqual([';', ',', '\t'])
  })
})

it('reads a git diff: counts, names, and a removed line that looks like a header', () => {
  const { files, intro } = parseDiff(['commit 1', '', 'diff --git a/x.sql b/x.sql', '--- a/x.sql', '+++ b/x.sql', '@@ -1,2 +1,2 @@', '--- old comment', '+-- new comment', ' keep',
    'diff --git a/new.txt b/new.txt', 'new file mode 100644', '--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1 @@', '+hello'].join('\n'))
  expect(intro).toBe('commit 1')
  expect(files.map((f: { name: string; plus: number; minus: number; what?: string }) => [f.name, f.plus, f.minus, f.what])).toEqual([['x.sql', 1, 1, undefined], ['new.txt', 1, 0, 'new']])
})

it('shrinks a large PNG until it fits, always from the original picture', async () => {
  const draws: unknown[] = [], sizes: Array<[number, number]> = []
  const canvas = (width = 0, height = 0) => ({
    width, height,
    toBlob(done: (b: { size: number; type: string }) => void, type: string) { sizes.push([this.width, this.height]); done({ size: this.width * this.height * 4, type }) },
    getContext: () => ({ drawImage: (from: unknown) => draws.push(from) }),
  })
  ;(globalThis as { document?: unknown }).document = { createElement: () => canvas() }
  const original = canvas(4096, 4096)
  const { blob, width, height } = await toPngBlob(original, 4096, 4096)
  delete (globalThis as { document?: unknown }).document
  expect(blob.type).toBe('image/png')
  expect(blob.size).toBeLessThanOrEqual(15 * 1024 * 1024)
  expect(sizes.length).toBeGreaterThan(1)
  expect([width, height]).toEqual(sizes.at(-1))
  expect(draws.every((d) => d === original)).toBe(true)
})

it('keeps a long screenshot at its own width and says when a picture had to shrink', async () => {
  const webp = new Blob(['RIFF....WEBP'], { type: 'image/webp' })
  const canvas = () => ({ toBlob: (done: (b: Blob) => void) => done(webp), getContext: () => ({ drawImage() {} }) })
  const made: Array<{ width: number; height: number }> = []
  vi.stubGlobal('document', { createElement: () => { const c = canvas(); made.push(c as never); return c } })
  const encode = async (width: number, height: number) => {
    vi.stubGlobal('createImageBitmap', async () => ({ width, height }))
    const { reduced } = await encodeImage(new Blob(['x']), 'webp')
    const c = made.at(-1)!
    return { width: c.width, height: c.height, reduced }
  }
  try {
    expect(await encode(1080, 12000)).toEqual({ width: 1080, height: 12000, reduced: undefined })
    expect(await encode(4096, 4096)).toEqual({ width: 4096, height: 4096, reduced: undefined })
    expect(await encode(800, 20000)).toEqual({ width: 655, height: 16383, reduced: '655 × 16383' })
    expect(await encode(1, 20000)).toEqual({ width: 1, height: 16383, reduced: '1 × 16383' })
    const photo = await encode(8064, 6048)
    expect(photo.width * photo.height).toBeLessThanOrEqual(4096 * 4096)
    expect(photo.width).toBeGreaterThan(4096)
    expect(photo.reduced).toBe(`${photo.width} × ${photo.height}`)
  } finally { vi.unstubAllGlobals() }
})
