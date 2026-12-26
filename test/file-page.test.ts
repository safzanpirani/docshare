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
  setAttribute() {}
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
  return { stage, fact, retry }
}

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
