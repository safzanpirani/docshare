import { afterEach, beforeEach, expect, it, vi } from 'vitest'

// The page around a shared file, on just enough of a document to see what is
// left on it after the connection broke.
class Fake extends EventTarget {
  id = ''
  className = ''
  hidden = false
  own = ''
  style = {}
  classList = { add() {}, remove() {}, toggle() {} }
  children: Fake[] = []
  parent?: Fake
  constructor(readonly tag: string) { super() }
  get textContent(): string { return this.own + this.children.map((c) => c.textContent).join('') }
  set textContent(text: string) { this.replaceChildren(); this.own = text }
  attributes: Record<string, string> = {}
  setAttribute(name: string, value: string) { this.attributes[name] = value }
  showModal() {}
  adopt(kids: Array<Fake | string>) {
    return kids.map((k) => {
      const node = typeof k === 'string' ? Object.assign(new Fake('#text'), { own: k }) : k
      node.remove()
      node.parent = this
      return node
    })
  }
  append(...kids: Array<Fake | string>) { this.children.push(...this.adopt(kids)) }
  prepend(...kids: Array<Fake | string>) { this.children.unshift(...this.adopt(kids)) }
  replaceChildren(...kids: Array<Fake | string>) { for (const c of [...this.children]) c.remove(); this.append(...kids) }
  after(node: Fake) { const [kid] = this.parent!.adopt([node]); this.parent!.children.splice(this.parent!.children.indexOf(this) + 1, 0, kid) }
  remove() { if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1); this.parent = undefined }
  get isConnected(): boolean { return this.tag === 'body' || !!this.parent?.isConnected }
  all(): Fake[] { return [this, ...this.children.flatMap((c) => c.all())] }
}

beforeEach(() => { vi.spyOn(console, 'error').mockImplementation(() => {}) })
afterEach(() => {
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
  vi.resetModules()
})

async function openFile(cfg: Record<string, unknown>, ...onStage: Fake[]) {
  const body = new Fake('body')
  const add = (id: string, parent = body) => { const n = Object.assign(new Fake('div'), { id }); parent.append(n); return n }
  add('cfg').textContent = JSON.stringify({ id: 'a', name: 'a', ext: '', path: '/d/a/a', size: 3e6, complete: false, ...cfg })
  add('tools')
  const fact = add('fact')
  const stage = add('stage')
  stage.append(...onStage)
  vi.stubGlobal('document', Object.assign(new EventTarget(), {
    body, querySelectorAll: () => [],
    getElementById: (id: string) => body.all().find((n) => n.id === id) ?? null,
    createElement: (tag: string) => new Fake(tag), createElementNS: (_ns: string, tag: string) => new Fake(tag),
  }))
  vi.stubGlobal('window', { OfflineAudioContext: class {} })
  vi.stubGlobal('addEventListener', vi.fn())
  vi.stubGlobal('ResizeObserver', class { observe() {} })
  // @ts-expect-error plain JavaScript, bundled by scripts/build.mjs
  await import('../client/view.js')
  const retry = () => stage.all().filter((n) => n.tag === 'button' && n.textContent === 'Try again')
  return { body, stage, fact, retry }
}

class Menu extends Fake {
  id = 'more'
  items = new Fake('div')
  querySelector() { return this.items }
}

it('deletes all files of a link for everyone, or names those that are still online', async () => {
  const at = { href: '/c/group', hash: '' }
  vi.stubGlobal('location', at)
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === 'docshare.recent' ? '[{"id":"a"}]' : null })
  const answers = [
    Response.json({ error: 'delete_incomplete', files: 1, fileIds: ['x'], stillOnline: [{ id: 'y', filename: 'y.txt', url: '/d/y/y.txt', reason: 'could not be deleted' }] }, { status: 500 }),
    Response.json({ deleted: true, files: 1, fileIds: ['y'] }),
  ]
  vi.stubGlobal('fetch', vi.fn(async () => answers.shift()))
  const menu = new Menu('details')
  const { body } = await openFile({ kind: 'collection', files: [{ name: 'x.txt' }, { name: 'y.txt' }] }, menu)
  const [button] = menu.items.children
  const press = () => button.dispatchEvent(new Event('click'))
  press()
  expect(button.textContent).toBe('Delete all 2 files for everyone?')
  press()
  await vi.waitFor(() => expect(body.all().find((n) => n.tag === 'dialog')?.textContent).toBe('Still online. Delete again to finish.Closey.txtcould not be deleted'))
  expect(at.href).toBe('/c/group')
  press()
  await vi.waitFor(() => expect(at.href).toBe('/'))
})

it('hands a table to pulp without telling its server where the file is', async () => {
  vi.stubGlobal('localStorage', { getItem: () => null })
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
  const menu = new Menu('details')
  const url = 'https://docs.example/d/a/a%20%26%20b.csv'
  const { stage } = await openFile({ kind: 'csv', url }, menu)
  await vi.waitFor(() => expect(stage.textContent).toContain('could not be opened here'))
  const link = new URL(menu.items.children[0].attributes.href)
  expect(link.origin + link.pathname + link.search).toBe('https://pulp.subintern.com/csv-to-pdf')
  expect(new URLSearchParams(link.hash.slice(1)).get('src')).toBe(`${url}?raw=1`) // as pulp reads it
})

it('says that only the first part of a text is there, and loads it again on request', async () => {
  const get = vi.fn(async () => { throw new TypeError('Failed to fetch') })
  vi.stubGlobal('fetch', get)
  const source = Object.assign(new Fake('pre'), { id: 'source', own: 'first lines' })
  const { stage, retry } = await openFile({ kind: 'text', ext: 'log' }, source)
  await vi.waitFor(() => expect(retry()).toHaveLength(1))
  expect(stage.textContent).toBe('first linesOnly the first part could be loaded. Try again')
  retry()[0].dispatchEvent(new Event('click'))
  expect(stage.textContent).toBe('first linesLoading the rest…')
  await vi.waitFor(() => expect(retry()).toHaveLength(1))
  expect(get).toHaveBeenCalledTimes(2)
  expect(stage.textContent).toBe('first linesOnly the first part could be loaded. Try again')
})

it('leaves the middle of a large log open until all of the next part has arrived', async () => {
  vi.stubGlobal('document', { createElement: (tag: string) => new Fake(tag) })
  // @ts-expect-error plain JavaScript, bundled by scripts/build.mjs
  const { Lines } = await import('../client/view/lines.js')
  const MB = 1024 * 1024
  const view = { cfg: { path: '/d/a/a.log' }, end: { from: 14 * MB }, append: vi.fn() }
  const gap = Lines.prototype.gap.call(view) as Fake
  const more = gap.all().find((n) => n.tag === 'button' && n.textContent === 'Load 8 MB more') as Fake & { disabled: boolean }
  const get = vi.fn()
  vi.stubGlobal('fetch', get)
  const press = async (says: string) => {
    more.dispatchEvent(new Event('click'))
    expect(more.disabled).toBe(true)
    await vi.waitFor(() => expect(more.disabled).toBe(false))
    expect(gap.textContent).toContain(says)
    expect(view.append).not.toHaveBeenCalled()
  }
  get.mockRejectedValueOnce(new TypeError('Failed to fetch'))
  await press('10 MB not loaded. Loading failed, try again.')
  get.mockResolvedValueOnce(new Response(new Uint8Array(5), { status: 206 }))
  await press('Loading failed, try again.')
  get.mockResolvedValueOnce(new Response('This link has ended', { status: 410 }))
  await press('This link has ended.')
  get.mockResolvedValueOnce(new Response(new Uint8Array(8 * MB), { status: 206 }))
  more.dispatchEvent(new Event('click'))
  await vi.waitFor(() => expect(view.append).toHaveBeenCalledOnce())
  expect(view.append.mock.calls[0][0]).toHaveLength(8 * MB)
  expect(view.append.mock.calls[0][1]).toBe(12 * MB)
  expect(get.mock.calls.map(([, init]) => init.headers.range)).toEqual(Array(4).fill(`bytes=${4 * MB}-${12 * MB - 1}`))
})

it('offers the download when a file of unknown kind breaks off before its text arrives', async () => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(new Response('plain words')).mockRejectedValue(new TypeError('Failed to fetch')))
  const { stage } = await openFile({ kind: 'file' }, new Fake('div'))
  await vi.waitFor(() => expect(console.error).toHaveBeenCalled())
  expect(stage.textContent).toContain('This file could not be opened here.Download')
})

class Player extends Fake {
  id = 'media'
  error: { code: number } | null = null
  readyState = 1
  currentTime = 0
  duration = 600
  paused = true
  playbackRate = 1
  videoWidth = 1920
  videoHeight = 1080
  loads = 0
  load() { this.loads++; this.error = null; this.readyState = 0; this.currentTime = 0; this.paused = true; this.playbackRate = 1 }
  async play() { this.paused = false }
  fail(code: number) { this.error = { code }; this.dispatchEvent(new Event('error')) }
}

it('keeps the audio player when only its waveform could not be made', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('Failed to fetch') }))
  const player = new Player('audio')
  await openFile({ kind: 'audio' }, player)
  await vi.waitFor(() => expect(console.error).toHaveBeenCalled())
  expect(player.isConnected).toBe(true)
})

it.each(['video', 'audio', 'image'])('keeps the %s when the script for its extras does not arrive', async (kind) => {
  const lost = () => { throw new TypeError('Failed to fetch dynamically imported module') }
  vi.doMock('../client/view/media.js', lost)
  vi.doMock('../client/view/image.js', lost)
  try {
    const player = new Player(kind)
    await openFile({ kind }, player)
    await vi.waitFor(() => expect(console.error).toHaveBeenCalled())
    expect(player.isConnected).toBe(true)
  } finally {
    vi.doUnmock('../client/view/media.js')
    vi.doUnmock('../client/view/image.js')
  }
})

it('keeps a video through a lost connection and goes on at the same place', async () => {
  const player = new Player('video')
  const { stage, fact, retry } = await openFile({ kind: 'video' }, player)
  await vi.waitFor(() => expect(fact.textContent).not.toBe(''))
  Object.assign(player, { currentTime: 40, paused: false, playbackRate: 1.5 })
  player.fail(2)
  expect(stage.textContent).toBe('Connection lost. Try again')
  retry()[0].dispatchEvent(new Event('click'))
  expect(stage.textContent).toBe('')
  player.fail(4) // still no connection, reported as an unknown format
  expect(player.isConnected).toBe(true)
  expect(retry()).toHaveLength(1)
  retry()[0].dispatchEvent(new Event('click'))
  player.dispatchEvent(new Event('loadedmetadata'))
  expect(player).toMatchObject({ loads: 2, currentTime: 40, paused: false, playbackRate: 1.5 })
  player.fail(3)
  expect(player.isConnected).toBe(false)
  expect(stage.textContent).toContain('This browser cannot play this video.')
})

it('still says so when the browser cannot play a video at all', async () => {
  const player = Object.assign(new Player('video'), { readyState: 0, error: { code: 4 } })
  const { stage } = await openFile({ kind: 'video' }, player)
  await vi.waitFor(() => expect(stage.textContent).toContain('This browser cannot play this video.'))
})
