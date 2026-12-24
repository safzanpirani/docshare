import { expect, it, vi } from 'vitest'

// Exercise the page's event handlers without a browser. The upload engine has
// its own tests; here one file fails admission and another is cancelled.
const send = vi.hoisted(() => ({ sendFile: vi.fn(), api: vi.fn(), forget: vi.fn(), ApiError: Error }))
vi.mock('../client/up/send.js', () => send)

it('retries only unfinished files and copies a group link in the original order', async () => {
  class Control extends EventTarget {
    classList = { add() {}, remove() {}, toggle() {} }
    style = {}
    dataset = {}
    hidden = false
    lastChild = {}
    files: File[] = []
    appendChild() {}
    setAttribute() {}
  }
  const elements = new Map<string, Control>()
  const element = () => new Control()
  const get = (id: string) => {
    if (!elements.has(id)) elements.set(id, element())
    return elements.get(id)!
  }
  const copy = vi.fn(async () => {})
  const started: string[] = []
  vi.stubGlobal('window', new EventTarget())
  vi.stubGlobal('addEventListener', vi.fn())
  vi.stubGlobal('document', Object.assign(element(), { getElementById: get, createElement: element, querySelectorAll: () => [] }))
  vi.stubGlobal('navigator', { clipboard: { writeText: copy } })
  vi.stubGlobal('localStorage', { getItem: () => null, setItem() {} })
  vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false })))
  vi.stubGlobal('setInterval', vi.fn())
  send.sendFile.mockImplementation(async (file: File, { signal }: { signal: AbortSignal }) => {
    started.push(file.name)
    if (started.length === 2) throw new Error('refused')
    if (started.length === 3) get('cancel').dispatchEvent(new Event('click'))
    signal.throwIfAborted()
    return { id: file.name, filename: file.name, url: `/d/${file.name}` }
  })
  send.api.mockResolvedValue({ id: 'group', count: 4, url: '/c/group' })
  try {
    // The page binds the controls at module load, after the document is ready.
    // @ts-expect-error plain JavaScript, bundled by scripts/build.mjs
    await import('../client/app.js')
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
  } finally { vi.unstubAllGlobals() }
})
