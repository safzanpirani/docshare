import { afterEach, expect, it, vi } from 'vitest'

// Exercise the page's event handlers without a browser. The upload engine has
// its own tests; here one file fails admission and another is cancelled.
const send = vi.hoisted(() => ({ sendFile: vi.fn(), api: vi.fn(), ApiError: Error }))
vi.mock('../client/up/send.js', () => send)
const images = vi.hoisted(() => ({ encodeImage: vi.fn() }))
vi.mock('../client/up/images.js', () => images)

afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
  vi.useRealTimers()
  vi.resetModules()
})

async function openPage(stored: Record<string, string> = {}) {
  class Control extends EventTarget {
    classList = { add() {}, remove() {}, toggle() {} }
    style = {}
    dataset = {}
    hidden = false
    lastChild = {}
    innerHTML = ''
    files: File[] = []
    appendChild() {}
    setAttribute() {}
  }
  const elements = new Map<string, Control>()
  const made: Control[] = []
  const element = () => { const el = new Control(); made.push(el); return el }
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, element())
    return elements.get(id)!
  }
  const copy = vi.fn(async () => {})
  const page = new EventTarget()
  vi.stubGlobal('window', page)
  vi.stubGlobal('addEventListener', vi.fn())
  vi.stubGlobal('document', Object.assign(element(), { getElementById: get, createElement: element, querySelectorAll: () => [] }))
  vi.stubGlobal('navigator', { clipboard: { writeText: copy } })
  vi.stubGlobal('localStorage', { getItem: (key: string) => stored[key] ?? null, setItem() {} })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('setInterval', vi.fn())
  // The page binds the controls at module load, after the document is ready.
  // @ts-expect-error plain JavaScript, bundled by scripts/build.mjs
  await import('../client/app.js')
  return { page, get, copy, made }
}

it('retries only unfinished files and copies a group link in the original order', async () => {
  const { get, copy } = await openPage()
  const started: string[] = []
  send.sendFile.mockImplementation(async (file: File, { signal }: { signal: AbortSignal }) => {
    started.push(file.name)
    if (started.length === 2) throw new Error('refused')
    if (started.length === 3) get('cancel').dispatchEvent(new Event('click'))
    signal.throwIfAborted()
    return { id: file.name, filename: file.name, url: `/d/${file.name}` }
  })
  send.api.mockResolvedValue({ id: 'group', count: 4, url: '/c/group' })
  const picker = get('file-input')
  picker.files = ['a', 'b', 'c', 'd'].map((name) => new File(['x'], name))
  picker.dispatchEvent(new Event('change'))
  await vi.waitFor(() => expect(get('retry').hidden).toBe(false))
  expect(started).toEqual(['a', 'b', 'c'])
  expect(copy).not.toHaveBeenCalled()
  get('retry').dispatchEvent(new Event('click'))
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith('/c/group'))
  expect(started).toEqual(['a', 'b', 'c', 'b', 'c', 'd'])
  expect(send.api).toHaveBeenCalledWith('/api/collection', expect.anything(), { ids: ['a', 'b', 'c', 'd'] })
  expect(get('retry').hidden).toBe(true)
  expect(get('cancel').hidden).toBe(true)
})

it('deletes the files with their link, and names those that are still online', async () => {
  const expiresAt = Date.now() + 1e6
  const item = (id: string, url: string) => ({ kind: 'doc', id, filename: '2 files', contentType: 'x', url, size: 1, uploadedAt: 1, expiresAt })
  const recent = JSON.stringify([item('group', '/c/group'), item('a', '/d/a/a.bin'), item('b', '/d/b/b.bin'), item('other', '/d/other/o.bin')])
  const { get, made } = await openPage({ 'docshare.recent': recent })
  let saved = recent
  vi.stubGlobal('localStorage', {
    getItem: (key: string) => key === 'docshare.recent' ? saved : null,
    setItem: (key: string, value: string) => { if (key === 'docshare.recent') saved = value },
  })
  Object.assign(get('confirm'), { classList: { add() {}, remove() {}, contains: () => false }, querySelector: () => get('confirm-modal') })
  for (const id of ['confirm-ok', 'confirm-cancel']) Object.assign(get(id), { focus() {} })
  const text = (id: string) => (get(id) as unknown as { textContent: string }).textContent
  const ids = () => JSON.parse(saved).map((x: { id: string }) => x.id)
  const press = made.find((el) => el.innerHTML.includes('Delete'))! // of the first card
  const remove = async (status: number, body: unknown) => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(body, { status })))
    press.dispatchEvent(new Event('click'))
    expect(text('confirm-msg')).toContain('This link and its 2 files will be removed')
    get('confirm-ok').dispatchEvent(new Event('click'))
  }
  await remove(500, { error: 'delete_incomplete', files: 1, fileIds: ['a'], stillOnline: [{ id: 'b', filename: 'b.bin', url: '/d/b/b.bin', reason: 'could not be deleted' }] })
  await vi.waitFor(() => expect(text('drop-status')).toBe('still online: b.bin (could not be deleted) · delete the link again'))
  expect(ids()).toEqual(['group', 'b', 'other'])
  await remove(200, { deleted: true, files: 1, fileIds: ['b'] })
  await vi.waitFor(() => expect(text('toast')).toBe('deleted the link and 1 file'))
  expect(ids()).toEqual(['other'])
})

it('shows the upload date and time of a card on the same clock', async () => {
  vi.stubEnv('TZ', 'Asia/Kolkata')
  const uploadedAt = Date.parse('2026-12-26T01:00:00+05:30')
  const { made } = await openPage({
    'docshare.recent': JSON.stringify([{ kind: 'doc', id: 'a', filename: 'a.bin', url: '/d/a/a.bin', size: 1, uploadedAt, expiresAt: uploadedAt + 86_400_000 }]),
  })
  expect(made.map((el) => el.innerHTML).find((html) => html.includes('UTC'))).toContain('Dec 25, 2026, 19:30 UTC')
})

it('names pasted text after the date and time on the person\'s own clock', async () => {
  vi.stubEnv('TZ', 'Asia/Kolkata')
  vi.useFakeTimers({ toFake: ['Date'], now: Date.parse('2026-12-26T01:02:03+05:30') })
  const { page } = await openPage()
  send.sendFile.mockReset().mockResolvedValue({ id: 'a', filename: 'a', url: '/d/a' })
  page.dispatchEvent(Object.assign(new Event('paste'), { clipboardData: { items: [], getData: () => 'some text' } }))
  await vi.waitFor(() => expect(send.sendFile).toHaveBeenCalled())
  expect(send.sendFile.mock.calls[0][0].name).toBe('snippet-2026-12-26T01-02-03.txt')
})

it('says that a picture was made smaller', async () => {
  const { get, copy } = await openPage()
  images.encodeImage.mockResolvedValue({ blob: new Blob(['x'], { type: 'image/webp' }), reduced: '655 × 16383' })
  vi.stubGlobal('fetch', vi.fn(async () => Response.json({ id: 'a', url: '/i/a.webp', format: 'webp', size: 1 })))
  const picker = get('file-input')
  picker.files = [new File(['x'], 'chat.png', { type: 'image/png' })]
  picker.dispatchEvent(new Event('change'))
  await vi.waitFor(() => expect(copy).toHaveBeenCalledWith('/i/a.webp'))
  expect((get('drop-status') as unknown as { textContent: string }).textContent).toContain('made smaller, 655 × 16383 px')
})

it('promises that parts are kept only when they are', async () => {
  const { get } = await openPage()
  const status = get('drop-status') as unknown as { textContent: string }
  vi.spyOn(console, 'error').mockImplementation(() => {})
  send.sendFile.mockReset()
    .mockRejectedValueOnce(Object.assign(new Error('network'), { kept: true }))
    .mockRejectedValueOnce(Object.assign(new Error('network'), { kept: false }))
  const picker = get('file-input')
  picker.files = [new File(['x'], 'a.bin')]
  picker.dispatchEvent(new Event('change'))
  await vi.waitFor(() => expect(get('retry').hidden).toBe(false))
  expect(status.textContent).toBe('connection lost · what was sent is kept')
  get('retry').dispatchEvent(new Event('click'))
  await vi.waitFor(() => expect(get('retry').hidden).toBe(false))
  expect(status.textContent).toBe('connection lost')
})

it('asks again when the uploads it may delete are no longer enough', async () => {
  const { get } = await openPage()
  const classes = new Set<string>()
  Object.assign(get('confirm'), {
    classList: { add: (c: string) => classes.add(c), remove: (c: string) => classes.delete(c), contains: (c: string) => classes.has(c) },
    querySelector: () => get('confirm-modal'),
  })
  // Enter presses the button in focus, so a question about deleting must not start on "Delete".
  const focused: string[] = []
  for (const id of ['confirm-ok', 'confirm-cancel']) Object.assign(get(id), { focus: () => focused.push(id) })
  const oldest = ['x', 'y'], asked: unknown[] = []
  send.api.mockReset().mockImplementation(async (path: string, _headers: unknown, body: { evict?: string[] }) => {
    if (path === '/api/make-room') return { fits: true, wouldDelete: [{ id: oldest[0], filename: `${oldest[0]}.txt` }] }
    asked.push(body.evict)
    if (body.evict?.[0] === 'y') return { id: 'new' }
    if (body.evict) oldest.shift() // another tab was faster
    throw Object.assign(new Error('daily_count'), { code: 'daily_count' })
  })
  send.sendFile.mockReset().mockImplementation(async (_file: File, { begin }: { begin: () => Promise<{ id: string }> }) => ({ ...await begin(), url: '/d/new', size: 1 }))
  const picker = get('file-input')
  picker.files = [new File(['x'], 'a.bin')]
  picker.dispatchEvent(new Event('change'))
  for (const name of ['x.txt', 'y.txt']) {
    await vi.waitFor(() => expect(classes.has('open') && (get('confirm-msg') as unknown as { textContent: string }).textContent).toContain(name))
    get('confirm-ok').dispatchEvent(new Event('click'))
  }
  await vi.waitFor(() => expect(asked).toEqual([undefined, ['x'], ['y']]))
  expect(focused).toEqual(['confirm-cancel', 'confirm-cancel'])
})
