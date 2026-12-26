// Run with node --test test/cli.test.mjs. Only loopback and a fresh owner account.
import assert from 'node:assert/strict'
import { execFile, spawn, spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { promisify } from 'node:util'
import { inflateRawSync } from 'node:zlib'

test('CLI resumes only unchanged files, prints the finalized expiry, and falls back to presign', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'docshare-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'a.txt')
  const uploads = []
  let serial = 0, legacy = false, failFinalize = true
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const send = (value, status = 200) => { res.writeHead(status); res.end(JSON.stringify(value)) }
    if (legacy && req.url === '/api/doc/multipart') return send({}, 404)
    if (req.url === '/api/doc/multipart' || req.url === '/api/doc/presign') {
      const id = `example${++serial}`
      const method = legacy ? { putUrl: `${url}/storage` } : { partSize: 16777216, parts: 1, uploadId: `session-${id}` }
      return send({ id, ...method, downloadUrl: `${url}/d/${id}/a.txt`, expiresAt: 1000 })
    }
    if (req.url.startsWith('/api/doc/part/') || req.url === '/storage') {
      uploads.push([body, req.headers['x-upload-id']])
      return send({ etag: 'stored' })
    }
    if (req.url === '/api/doc/finalize') return failFinalize ? send({ error: 'interrupted' }, 500) : send({ id: JSON.parse(body).id, expiresAt: 9000 })
    return send({}, 404)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  const run = (...flags) => promisify(execFile)('bash', ['skills/docshare/upload.sh', ...flags, file], {
    env: { PATH: process.env.PATH, HOME: dir, DOCSHARE_ENDPOINT: url, DOCSHARE_OWNER_TOKEN: 'test-owner-token-only' },
    timeout: 10000,
  })
  await writeFile(file, 'old')
  await utimes(file, 1000, 1000)
  await assert.rejects(run(), { code: 2 })
  await assert.rejects(run(), { code: 2 })
  assert.equal(serial, 1)
  await writeFile(file, 'new')
  await utimes(file, 1000, 1000)
  failFinalize = false
  const { stdout } = await run('--json')
  assert.deepEqual(JSON.parse(stdout), {
    id: 'example2', address: 'docshare://example2', url: `${url}/d/example2/a.txt`, rawUrl: `${url}/d/example2/a.txt?raw=1`,
    filename: 'a.txt', size: 3, expiresAt: 9000,
  })
  legacy = true
  assert.equal((await run()).stdout, `${url}/d/example3/a.txt\n`)
  assert.deepEqual(uploads, [['old', 'session-example1'], ['new', 'session-example2'], ['new', undefined]])
})

// A small server and one file, for the tests that only differ in the answers.
async function setup(t, answer, tool = 'upload.sh') {
  const dir = await mkdtemp(join(tmpdir(), 'docshare-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'a.txt')
  await writeFile(file, 'hello')
  const seen = { begun: 0, sent: 0 }
  const server = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const bytes = Buffer.concat(chunks), body = bytes.toString()
    const send = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)) }
    if (req.url === '/api/doc/multipart') seen.begun++
    if (req.url.startsWith('/api/doc/part/')) seen.sent++
    if (await answer({ url: req.url, body, bytes, send, seen })) return
    if (req.url === '/api/doc/multipart') {
      const id = `example${seen.begun}`
      const { size, filename } = JSON.parse(body)
      return send({ id, partSize: 1048576, parts: Math.ceil(size / 1048576), uploadId: `session-${id}`, downloadUrl: `${url}/d/${id}/${filename}`, expiresAt: 1000 })
    }
    if (req.url.startsWith('/api/doc/part/')) return send({ etag: 'stored' })
    if (req.url === '/api/doc/finalize') return send({ id: JSON.parse(body).id, expiresAt: 9000 })
    if (req.url === '/api/usage') return send({ makeRoomKeeps: true })
    return send({}, 404)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => { server.closeAllConnections(); server.close() })
  const url = `http://127.0.0.1:${server.address().port}`
  const env = { PATH: process.env.PATH, HOME: dir, DOCSHARE_ENDPOINT: url, DOCSHARE_OWNER_TOKEN: 'test-owner-token-only' }
  const [shell, ...before] = command(tool)
  const start = (...args) => {
    const done = promisify(execFile)(shell, [...before, ...args], { env, timeout: 60000 })
    done.catch(() => undefined) // the test awaits it later
    return done
  }
  return { dir, file, url, seen, start, env }
}

// What the Windows script shares with upload.sh is tested where a PowerShell is at hand.
const TOOLS = [['upload.sh', {}], ['upload.ps1', { skip: !!spawnSync('pwsh', ['-v']).error && 'no pwsh here' }]]
const command = (tool) => tool === 'upload.sh' ? ['bash', `skills/docshare/${tool}`] : ['pwsh', '-NoProfile', '-File', `skills/docshare/${tool}`]

test('CLI starts over when the server no longer knows a finished transfer', async (t) => {
  let lost = false
  const { file, url, seen, start } = await setup(t, ({ url, body, send }) => {
    if (url !== '/api/doc/finalize' || JSON.parse(body).id !== 'example1') return false
    send({ error: lost ? 'not_found' : 'interrupted' }, lost ? 404 : 500)
    return true
  })
  await assert.rejects(start(file), { code: 2 })
  lost = true
  assert.equal((await start(file)).stdout, `${url}/d/example2/a.txt\n`)
  assert.equal(seen.begun, 2)
})

test('CLI leaves a file alone while another command sends it, and takes over from a dead one', async (t) => {
  let hold = true, arrived, release
  const held = []
  const waiting = () => new Promise((resolve) => { arrived = resolve })
  const { dir, file, url, seen, start } = await setup(t, async ({ url, send }) => {
    if (!hold || !url.startsWith('/api/doc/part/')) return false
    held.push(() => send({ etag: 'stored' }))
    arrived()
    return true
  })
  release = () => { hold = false; for (const go of held.splice(0)) go() }
  const unfinished = join(dir, '.local/state/docshare/unfinished')
  const locks = async () => (await readdir(unfinished)).filter((name) => name.includes('.lock'))

  let sending = waiting()
  const first = start(file)
  await sending
  await assert.rejects(start(file), (e) => {
    assert.equal(e.stdout, '')
    assert.match(e.stderr, new RegExp(`already sending this file \\(process ${first.child.pid}\\).*docshare ls`))
    return e.code === 2
  })
  release()
  assert.equal((await first).stdout, `${url}/d/example1/a.txt\n`)
  assert.deepEqual([seen.begun, seen.sent], [1, 1])
  assert.deepEqual(await readdir(unfinished), [])

  // Killed without a chance to clean up; then its id belongs to another program.
  for (const reused of [false, true]) {
    hold = true
    sending = waiting()
    const killed = start(file)
    await sending
    // Its curl lives on and still holds the output, so wait for the exit alone.
    killed.child.kill('SIGKILL')
    await once(killed.child, 'exit')
    const [lock] = await locks()
    if (reused) {
      const old = await readFile(join(unfinished, lock), 'utf8')
      await writeFile(join(unfinished, lock), old.replace(/^\d+/, String(process.pid)))
    }
    hold = false
    const next = await start(file)
    assert.match(next.stderr, /Continuing/)
    assert.equal(next.stdout, `${url}/d/example${seen.begun}/a.txt\n`)
    assert.deepEqual(await locks(), [])
    release()
  }
  assert.equal(seen.begun, 3)
})

test('CLI sends a file whose permissions or tags change on the way, but not one whose content does', async (t) => {
  let onPart, broken = false
  const { file, url, seen, start } = await setup(t, async ({ url, send }) => {
    if (url.startsWith('/api/doc/part/')) await onPart?.()
    if (!broken || url !== '/api/doc/finalize') return false
    send({ error: 'interrupted' }, 500)
    return true
  })
  onPart = () => chmod(file, 0o600)
  assert.equal((await start(file)).stdout, `${url}/d/example1/a.txt\n`)

  // Between two runs.
  onPart = undefined
  broken = true
  await assert.rejects(start(file), { code: 2 })
  await chmod(file, 0o644)
  broken = false
  const next = await start(file)
  assert.match(next.stderr, /Continuing/)
  assert.equal(next.stdout, `${url}/d/example2/a.txt\n`)
  assert.deepEqual([seen.begun, seen.sent], [2, 2])

  // Rewritten with the same size and modification time.
  await utimes(file, 1000, 1000)
  onPart = async () => { await writeFile(file, 'world'); await utimes(file, 1000, 1000) }
  await assert.rejects(start(file), (e) => e.code === 2 && /file changed during upload/.test(e.stderr))
})

test('CLI --together shows what is online when it breaks, and sends nothing twice', async (t) => {
  let broken = 'example3', gone = [], collections = 0, ids
  const { dir, url, seen, start } = await setup(t, ({ url, body, send }) => {
    if (url === '/api/doc/finalize' && JSON.parse(body).id === broken) { send({ error: 'interrupted' }, 500); return true }
    if (url !== '/api/collection') return false
    collections++
    ids = JSON.parse(body).ids
    if (collections === 1) send({ error: 'interrupted' }, 502)
    else if (gone.length) send({ error: 'not_found', missing: gone }, 404)
    else send({ id: 'together1', url: 'http://x/c/together1', expiresAt: 9000 })
    return true
  })
  const files = ['a', 'b', 'c'].map((name) => join(dir, `${name}.txt`))
  for (const f of files) await writeFile(f, f)
  const empty = join(dir, 'empty.txt')
  await writeFile(empty, '')
  await assert.rejects(start('--together', ...files, empty), { code: 65 })
  assert.equal(seen.begun, 0)

  await assert.rejects(start('--together', ...files), (e) => {
    assert.equal(e.stdout, '')
    assert.match(e.stderr, new RegExp(`Already online:\n  ${url}/d/example1/a.txt\n  ${url}/d/example2/b.txt\n$`))
    return e.code === 2
  })
  assert.deepEqual([seen.begun, seen.sent], [3, 3])
  // The link gets no answer the first time, and then an upload has ended.
  broken = undefined
  gone = ['example2']
  await assert.rejects(start('--together', ...files), (e) => /example1\/a\.txt\n.*example3\/c\.txt\n$/.test(e.stderr) && !/example2/.test(e.stderr))
  assert.deepEqual([seen.begun, seen.sent, collections], [3, 3, 2])
  gone = []
  const { stdout, stderr } = await start('--together', ...files)
  assert.equal(stdout, 'http://x/c/together1\n')
  assert.doesNotMatch(stderr, /Already online/)
  assert.deepEqual(ids, ['example1', 'example4', 'example3'])
  assert.deepEqual([seen.begun, seen.sent], [4, 4])
  assert.deepEqual(await readdir(join(dir, '.local/state/docshare/unfinished')), [])

  await start('--together', files[0], files[0])
  assert.deepEqual(ids, ['example5', 'example6'])
})

test('CLI --together keeps its finished files to itself and does not delete them to make room', async (t) => {
  let hold = true, full = true, gone = false, release, arrived, ids
  const keep = []
  const sending = new Promise((resolve) => { arrived = resolve })
  const { dir, file, url, seen, start } = await setup(t, async ({ url, body, send, seen }) => {
    if (url === '/api/doc/multipart') keep.push([...new Set(JSON.parse(body).keep)])
    if (hold && url === '/api/doc/part/example2/1') await new Promise((resolve) => { hold = false; release = resolve; arrived() })
    if (gone && url === '/api/doc/finalize' && JSON.parse(body).id === 'example1') { send({ error: 'not_found' }, 404); return true }
    if (url !== '/api/collection') return false
    ids = JSON.parse(body).ids
    if (full) send({ error: 'storage_full' }, 507)
    else send({ id: 'together1', url: 'http://x/c/together1', expiresAt: 9000 })
    return true
  })
  const second = join(dir, 'b.txt')
  await writeFile(second, 'second')
  const together = () => start('--together', '--make-room', file, second)
  const first = together()
  await sending
  assert.equal((await start(file)).stdout, `${url}/d/example3/a.txt\n`)
  release()
  await assert.rejects(first, { code: 3 })
  assert.deepEqual([ids, seen.sent], [['example1', 'example2'], 3])

  // The first file is deleted meanwhile, so its place has to be made again.
  gone = true
  full = false
  assert.equal((await together()).stdout, 'http://x/c/together1\n')
  assert.deepEqual([ids, seen.sent], [['example4', 'example2'], 4])
  assert.deepEqual(keep, [[], ['example1'], [], ['example2']])
  assert.deepEqual(await readdir(join(dir, '.local/state/docshare/unfinished')), [])
})

test('CLI --together does not take over the finished files of another owner or server', async (t) => {
  let ids
  const asked = []
  const answer = ({ url, body, send }) => {
    if (url === '/api/doc/multipart') asked.push([...new Set(JSON.parse(body).keep)])
    if (url !== '/api/collection') return false
    ids = JSON.parse(body).ids
    send({ error: 'storage_full' }, 507)
    return true
  }
  const { dir, file, seen, start, env } = await setup(t, answer)
  const other = await setup(t, answer)
  const second = join(dir, 'b.txt')
  await writeFile(second, 'second')
  const together = () => assert.rejects(start('--together', '--make-room', file, second), { code: 3 })
  await together()
  env.DOCSHARE_OWNER_TOKEN = 'another-owner-token'
  await together()
  assert.deepEqual(ids, ['example3', 'example4'])
  env.DOCSHARE_ENDPOINT = other.url
  await together()
  assert.deepEqual([ids, other.seen.sent], [['example1', 'example2'], 2])
  assert.deepEqual(asked, [[], ['example1'], [], ['example3'], [], ['example1']])
  assert.equal(seen.sent, 4)
})

test('CLI --together lets no second command at its files before there is a link', async (t) => {
  let hold = true, release, arrived
  const links = []
  const sending = new Promise((resolve) => { arrived = resolve })
  const { dir, file, start } = await setup(t, async ({ url, body, send }) => {
    if (hold && url === '/api/doc/part/example2/1') await new Promise((resolve) => { hold = false; release = resolve; arrived() })
    if (url !== '/api/collection') return false
    links.push(JSON.parse(body).ids)
    send({ id: 'together1', url: 'http://x/c/together1', expiresAt: 9000 })
    return true
  })
  const together = (text) => {
    const run = start('--together', file, '-')
    run.child.stdin.end(text)
    return run
  }
  const first = together('one')
  await sending
  // The laptop slept for a day, and then something else is sent.
  const unfinished = join(dir, '.local/state/docshare/unfinished')
  const yesterday = Date.now() / 1000 - 86400
  for (const name of await readdir(unfinished)) await utimes(join(unfinished, name), yesterday, yesterday)
  await start(file)
  assert.equal((await readdir(unfinished)).length, 3)

  await assert.rejects(together('two'), (e) => e.code === 2 && e.stderr.includes(`already sending these files (process ${first.child.pid})`))
  release()
  await first
  await together('two')
  assert.deepEqual(links, [['example1', 'example2'], ['example4', 'example5']])
  assert.deepEqual(await readdir(unfinished), [])
})

test('CLI says when it cannot save its progress, and continues once it can', async (t) => {
  let full = true, sent
  const { dir, file, url, seen, start } = await setup(t, async ({ url }) => {
    if (!full || url !== '/api/doc/part/example1/3') return false
    // Nothing more can be written there, as on a full disk.
    const unfinished = join(dir, '.local/state/docshare/unfinished')
    const job = (await readdir(unfinished)).find((name) => !name.includes('.lock'))
    sent = join(unfinished, job, 'example1')
    while ((await readdir(sent)).filter((name) => /^\d+$/.test(name)).length < 2) await new Promise((resolve) => setTimeout(resolve, 20))
    await rename(sent, `${sent}.away`)
    await writeFile(sent, '')
    return false
  })
  await writeFile(file, randomBytes(2_500_000))
  await assert.rejects(start(file), (e) => e.code === 2 && /Is the disk full\?/.test(e.stderr) && !/Finalizing/.test(e.stderr))
  assert.equal(seen.sent, 3)
  await rm(sent)
  await rename(`${sent}.away`, sent)
  full = false
  assert.equal((await start(file)).stdout, `${url}/d/example1/a.txt\n`)
  assert.deepEqual([seen.begun, seen.sent], [1, 4])
})

test('CLI lets one of several simultaneous commands send a file', async (t) => {
  const { dir, file, seen, start } = await setup(t, async ({ url }) => {
    if (url.startsWith('/api/doc/part/')) await new Promise((resolve) => setTimeout(resolve, 3000))
    return false
  })
  const unfinished = join(dir, '.local/state/docshare/unfinished')
  const results = await Promise.allSettled(Array.from({ length: 6 }, () => start(file)))
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.deepEqual([seen.begun, seen.sent], [1, 1])
  assert.deepEqual(await readdir(unfinished), [])
})

test('CLI lets one of several simultaneous commands take over from a dead one', async (t) => {
  let arrived, allRefused, refused = 0
  const sending = new Promise((resolve) => { arrived = resolve })
  const others = new Promise((resolve) => { allRefused = resolve })
  const { dir, file, seen, start, env } = await setup(t, async ({ url, seen }) => {
    // The first one is killed before it gets an answer.
    if (url.startsWith('/api/doc/part/') && seen.sent === 1) return arrived() ?? true
    // Until the others have given up, or two are sending and never will.
    if (url === '/api/doc/finalize') await Promise.race([others, new Promise((resolve) => setTimeout(resolve, 15_000))])
    return false
  })
  const unfinished = join(dir, '.local/state/docshare/unfinished')
  const killed = start(file)
  await sending
  killed.child.kill('SIGKILL')
  await once(killed.child, 'exit')
  assert.equal((await readdir(unfinished)).filter((name) => name.endsWith('.lock')).length, 1)
  // One was even killed while it looked at the locks.
  await mkdir(`${unfinished}.guard`)

  // A busy machine: some time passes between reading a lock and acting on it.
  const bin = join(dir, 'bin')
  await mkdir(bin)
  await writeFile(join(bin, 'cat'), '#!/bin/bash\n/bin/cat "$@"; e=$?\ncase "$1" in *.lock*) sleep 0.$(( RANDOM % 8 )) ;; esac\nexit $e\n', { mode: 0o755 })
  env.PATH = `${bin}:${env.PATH}`
  const runs = Array.from({ length: 6 }, () => start(file))
  for (const run of runs) run.catch(() => { if (++refused === 5) allRefused() })
  const results = await Promise.allSettled(runs)
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1)
  assert.deepEqual([seen.begun, seen.sent], [1, 2])
  assert.deepEqual(await readdir(join(unfinished, '..')), ['unfinished'])
  assert.deepEqual(await readdir(unfinished), [])
})

test('CLI takes over from a dead command that had the same process id and arguments', async (t) => {
  let hold = true, arrived
  const sending = new Promise((resolve) => { arrived = resolve })
  const { dir, file, url, start, env } = await setup(t, ({ url }) => {
    if (!hold || !url.startsWith('/api/doc/part/')) return false
    arrived()
    return true
  })
  const killed = start(file)
  await sending
  // The same moment on another clock. Linux has it in ticks, but there stat names the file by local time.
  if (process.platform === 'darwin') env.TZ = 'America/New_York'
  await assert.rejects(start(file), /already sending this file/)
  killed.child.kill('SIGKILL')
  await once(killed.child, 'exit')
  await new Promise((resolve) => setTimeout(resolve, 1100)) // ps knows whole seconds
  hold = false
  // As in a container, where every command gets the same id.
  const again = 'for l in "$0"/*.lock; do old=$(cat "$l"); echo "$$ ${old#* }" >"$l"; done; exec bash skills/docshare/upload.sh "$1"'
  const { stdout } = await promisify(execFile)('bash', ['-c', again, join(dir, '.local/state/docshare/unfinished'), file], { env, timeout: 60000 })
  assert.equal(stdout, `${url}/d/example1/a.txt\n`)
})

test('CLI takes over from a killed command that its parent still lists', async (t) => {
  let hold = true, arrived
  const sending = new Promise((resolve) => { arrived = resolve })
  const { file, url, start, env } = await setup(t, ({ url }) => {
    if (!hold || !url.startsWith('/api/doc/part/')) return false
    arrived()
    return true
  })
  // sleep never collects it, like the first program of many containers.
  const parent = spawn('bash', ['-c', 'bash skills/docshare/upload.sh "$0" >/dev/null 2>&1 & echo $!; exec sleep 60', file], { env })
  t.after(() => parent.kill())
  const [pid] = await once(parent.stdout, 'data')
  await sending
  process.kill(Number(pid), 'SIGKILL')
  hold = false
  assert.equal((await start(file)).stdout, `${url}/d/example1/a.txt\n`)
})

test('CLI forgets uploads after a day, but not one that another command is still sending', async (t) => {
  let release, arrived
  const sending = new Promise((resolve) => { arrived = resolve })
  const { dir, file, url, seen, start } = await setup(t, async ({ url, seen }) => {
    if (seen.sent !== 1 || !url.startsWith('/api/doc/part/')) return false
    await new Promise((resolve) => { release = resolve; arrived() })
    return false
  })
  const unfinished = join(dir, '.local/state/docshare/unfinished')
  const first = start(file)
  await sending
  await mkdir(join(unfinished, '1-1'))
  await writeFile(join(unfinished, '1-1.lock'), '999999999 bash upload.sh\n')
  // The laptop slept for a day.
  const yesterday = Date.now() / 1000 - 86400
  for (const name of await readdir(unfinished)) await utimes(join(unfinished, name), yesterday, yesterday)
  const other = join(dir, 'b.txt')
  await writeFile(other, 'other')
  assert.equal((await start(other)).stdout, `${url}/d/example2/b.txt\n`)
  assert.deepEqual((await readdir(unfinished)).filter((name) => name.startsWith('1-1')), [])
  await assert.rejects(start(file), /already sending this file/)
  release()
  assert.equal((await first).stdout, `${url}/d/example1/a.txt\n`)
  assert.deepEqual([seen.begun, seen.sent], [2, 2])
  assert.deepEqual(await readdir(unfinished), [])
})

test('CLI continues a folder and piped input as long as the bytes are the same', async (t) => {
  let broken = true
  const { dir, url, seen, start } = await setup(t, ({ url, send }) => {
    if (!broken || url !== '/api/doc/finalize') return false
    send({ error: 'interrupted' }, 500)
    return true
  })
  const folder = join(dir, 'data')
  await mkdir(join(folder, 'sub'), { recursive: true })
  await writeFile(join(folder, 'big.bin'), randomBytes(2_500_000))
  await writeFile(join(folder, 'sub', 'empty'), '')
  await symlink('big.bin', join(folder, 'link'))
  const pipe = (text) => {
    const run = start('-')
    run.child.stdin.end(text)
    return run
  }
  const changed = async () => { await writeFile(join(folder, 'sub', 'empty'), 'no longer'); return start(folder) }
  for (const [run, runChanged] of [[() => start(folder), changed], [() => pipe('one'), () => pipe('two')]]) {
    const { begun, sent } = seen
    broken = true
    await assert.rejects(run(), { code: 2 })
    const parts = seen.sent - sent
    await new Promise((resolve) => setTimeout(resolve, 1100)) // zips keep whole seconds
    await assert.rejects(run(), (e) => /Continuing/.test(e.stderr))
    assert.deepEqual([seen.begun, seen.sent], [begun + 1, sent + parts])
    broken = false
    assert.match((await run()).stdout, new RegExp(`^${url}/d/example${begun + 1}/`))
    assert.deepEqual([seen.begun, seen.sent], [begun + 1, sent + parts])

    broken = true
    await assert.rejects(run(), { code: 2 })
    broken = false
    assert.doesNotMatch((await runChanged()).stderr, /Continuing/)
    assert.equal(seen.begun, begun + 3)
  }
})

// The names and contents in a zip; a link shows as { link: target }.
function unzip(zip) {
  const files = {}
  let at = zip.readUInt32LE(zip.length - 6)
  while (zip.readUInt32LE(at) === 0x02014b50) {
    const end = at + 46 + zip.readUInt16LE(at + 28), local = zip.readUInt32LE(at + 42)
    const name = zip.toString('utf8', at + 46, end)
    const from = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28)
    const packed = zip.subarray(from, from + zip.readUInt32LE(at + 20))
    const text = (zip.readUInt16LE(at + 10) ? inflateRawSync(packed) : packed).toString()
    if (!name.endsWith('/')) files[name] = zip.readUInt32LE(at + 38) >>> 28 === 0o12 ? { link: text } : text
    at = end + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32)
  }
  return files
}

for (const [archiver, tool, options] of [
  ['bsdtar', 'upload.sh', { skip: !!spawnSync('bsdtar', ['--version']).error && 'no bsdtar here' }],
  ['zip', 'upload.sh', { skip: !!spawnSync('zip', ['-v']).error && 'no zip here' }],
  ['ZipArchive', ...TOOLS[1]],
]) test(`${tool} puts what links lead to into the zip of a folder (${archiver})`, options, async (t) => {
  let zip
  const { dir, start, env } = await setup(t, ({ url: path, bytes, send }) => {
    if (path === '/api/doc/presign') return send({ id: 'example1', putUrl: `${env.DOCSHARE_ENDPOINT}/storage`, downloadUrl: '/d/example1/share.zip', expiresAt: 1000 }) ?? true
    if (path.startsWith('/api/doc/part/') || path === '/storage') zip = bytes
    if (path !== '/storage') return false
    send({})
    return true
  }, tool)
  if (archiver === 'zip') {
    env.BASH_ENV = join(dir, 'no-bsdtar')
    await writeFile(env.BASH_ENV, 'command() { [ "$*" != "-v bsdtar" ] && builtin command "$@"; }\n')
  }
  const share = join(dir, 'share'), logs = join(dir, 'outside', 'logs')
  await mkdir(join(share, 'sub'), { recursive: true })
  await mkdir(logs, { recursive: true })
  await writeFile(join(logs, '..', 'real.log'), 'real')
  const follow = tool === 'upload.sh' ? '--follow-links' : '-FollowLinks'
  let said
  const contents = async (...flags) => { zip = undefined; said = (await start(...flags, share)).stderr; return unzip(zip) }
  const refused = async (place, target, says, ...args) => {
    await symlink(target, place)
    zip = undefined
    await assert.rejects(start(...args, share), (e) => {
      assert.deepEqual([e.code, e.stdout, zip], [65, '', undefined])
      assert.ok(e.stderr.includes(says) && e.stderr.includes(`${place.slice(dir.length)} -> ${target}`), e.stderr)
      return true
    })
    await rm(place)
  }
  // Nothing at all is sent, not even the file named before the folder.
  await refused(join(share, 'linked.log'), '../outside/real.log', 'leads out of the folder', join(dir, 'a.txt'))
  await symlink('../outside/real.log', join(share, 'linked.log'))
  assert.deepEqual(await contents(follow), { 'share/linked.log': 'real' })
  await rm(join(share, 'linked.log'))

  await writeFile(join(share, 'README'), 'r')
  await writeFile(join(logs, 'old.txt'), 'old')
  await mkdir(join(share, 'gone')) // a name that a careless pattern would leave out as well
  await writeFile(join(share, 'gone', 'here'), 'h')
  await symlink('../README', join(share, 'sub', 'again'))
  await symlink('sub', join(share, 'twice'))
  await symlink(share, join(share, '.DS_Store')) // never goes along
  const odd = 'g[o]*n?e\\ $'
  await symlink('../nowhere', join(share, 'sub', odd))
  await symlink('self', join(share, 'self'))
  const inside = { 'share/README': 'r', 'share/gone/here': 'h', 'share/sub/again': 'r', 'share/twice/again': 'r' }
  assert.deepEqual(await contents(), inside)
  assert.ok(said.includes(`/share/sub/${odd} -> ../nowhere\n`) && said.includes('/share/self -> self\n'), said)

  await refused(join(share, 'sub', 'logs'), logs, 'leads out of the folder')
  await symlink(logs, join(share, 'sub', 'logs')) // a whole folder, with links in it
  await symlink('../real.log', join(logs, 'latest'))
  await symlink('nowhere', join(logs, 'lost'))
  assert.deepEqual(await contents(follow), {
    ...inside, 'share/sub/logs/old.txt': 'old', 'share/sub/logs/latest': 'real', 'share/twice/logs/old.txt': 'old', 'share/twice/logs/latest': 'real',
  })
  await refused(join(logs, 'back'), share, 'leads back', follow) // over two links
  await refused(join(share, 'sub', 'all'), dir, 'leads back', follow)
  await rm(join(share, 'sub', 'logs'))
  await refused(join(share, 'sub', 'up'), '..', 'leads back')
})

test('CLI does not continue the upload of another owner', async (t) => {
  let broken = true
  const { file, url, seen, start, env } = await setup(t, ({ url, send }) => {
    if (!broken || url !== '/api/doc/finalize') return false
    send({ error: 'interrupted' }, 500)
    return true
  })
  const pipe = () => {
    const run = start('-')
    run.child.stdin.end('piped')
    return run
  }
  for (const run of [() => start(file), pipe]) {
    const { begun } = seen
    env.DOCSHARE_OWNER_TOKEN = 'test-owner-token-only'
    broken = true
    await assert.rejects(run(), { code: 2 })
    broken = false
    env.DOCSHARE_OWNER_TOKEN = 'another-owner-token'
    const other = await run()
    assert.doesNotMatch(other.stderr, /Continuing/)
    assert.match(other.stdout, new RegExp(`^${url}/d/example${begun + 2}/`))
    env.DOCSHARE_OWNER_TOKEN = 'test-owner-token-only'
    assert.match((await run()).stdout, new RegExp(`^${url}/d/example${begun + 1}/`))
  }
})

for (const [tool, options] of TOOLS) test(`${tool} sends the saved token and admin key only to the server they are for`, options, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'docshare-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  // Nothing here reaches a network: what would be sent goes to a file.
  await mkdir(join(dir, 'bin'))
  await writeFile(join(dir, 'bin', 'curl'), `#!/bin/bash
while [ $# -gt 0 ]; do [ "$1" != -K ] || headers=$2; shift; done
sed -n 's/^header = "x-[a-z-]*: \\(.*\\)"$/\\1/p' "$headers" | tr '\\n' ' ' >"$HOME/sent"
printf '{"items":[]}\\n200'
`, { mode: 0o755 })
  const [shell, ...args] = tool === 'upload.sh' ? [...command(tool), 'ls'] : ['pwsh', '-NoProfile', '-Command', `
    function Invoke-WebRequest { param($Method, $Uri, $Headers, [switch]$UseBasicParsing)
      [System.IO.File]::WriteAllText("$HOME/sent", "$($Headers['x-owner-token']) $($Headers['x-admin-key'])")
      [pscustomobject]@{ StatusCode = 200; Content = '{"items":[]}' }
    }
    & ./skills/docshare/upload.ps1 ls`]
  const sent = async (endpoint, env = {}) => {
    await promisify(execFile)(shell, args, { env: { PATH: `${dir}/bin:${process.env.PATH}`, HOME: dir, ...endpoint && { DOCSHARE_ENDPOINT: endpoint }, ...env }, timeout: 60000 })
    return (await readFile(join(dir, 'sent'), 'utf8')).trim().split(' ')
  }
  const config = join(dir, '.config', 'docshare')
  const saved = (name) => readFile(join(config, name), 'utf8')
  await mkdir(config, { recursive: true })
  await writeFile(join(config, 'owner-token'), 'the-saved-owner-token')
  await writeFile(join(config, 'admin-key'), 'the-saved-admin-key')
  for (const endpoint of [undefined, 'https://docs.safzan.dev/', 'HTTPS://docs.safzan.dev', 'https://Docs.Safzan.DEV//', 'https://docs.safzan.dev:443', 'Https://DOCS.safzan.dev:443/']) {
    assert.deepEqual(await sent(endpoint), ['the-saved-owner-token', 'the-saved-admin-key'], endpoint)
  }

  for (const [endpoint, host] of [
    ['https://your.example', 'your.example'], ['https://docs.safzan.dev@Your.example:8443/x/', 'your.example_8443'], ['http://docs.safzan.dev', 'docs.safzan.dev'],
  ]) {
    const first = await sent(endpoint)
    assert.match(first.join(' '), /^[A-Za-z0-9_-]{32}$/)
    assert.deepEqual([await sent(endpoint), await saved(`owner-token.${host}`)], [first, first[0]])
  }
  assert.equal(await saved('owner-token'), 'the-saved-owner-token')
  assert.deepEqual((await readdir(config)).sort(), ['admin-key', 'owner-token', 'owner-token.docs.safzan.dev', 'owner-token.your.example', 'owner-token.your.example_8443'])

  const given = { DOCSHARE_OWNER_TOKEN: 'a-token-given-for-it', DOCSHARE_ADMIN_KEY: 'a-key-given-for-it' }
  assert.deepEqual(await sent('https://your.example', given), Object.values(given))
  if (tool !== 'upload.sh') return
  assert.deepEqual(await sent('https://your.example', { DOCSHARE_TOKEN_FILE: join(config, 'owner-token'), DOCSHARE_ADMIN_KEY_FILE: join(config, 'admin-key') }), ['the-saved-owner-token', 'the-saved-admin-key'])
})

test('CLI continues an upload to another server with the token it made for it', async (t) => {
  let broken = true
  const { file, url, seen, start, env } = await setup(t, ({ url, send }) => {
    if (!broken || url !== '/api/doc/finalize') return false
    send({ error: 'interrupted' }, 500)
    return true
  })
  delete env.DOCSHARE_OWNER_TOKEN
  await assert.rejects(start(file), { code: 2 })
  broken = false
  assert.equal((await start(file)).stdout, `${url}/d/example1/a.txt\n`)
  assert.deepEqual([seen.begun, seen.sent], [1, 1])
})

test('CLI finds an upload that the version before had finished without an answer', async (t) => {
  let mine
  const { dir, file, url, seen, start } = await setup(t, ({ url, send }) => {
    if (url !== '/api/mine') return false
    if (mine) send({ items: mine, admin: false })
    else send({ error: 'unavailable' }, 503)
    return true
  })
  const unfinished = join(dir, '.local/state/docshare/unfinished')
  const id = 'finished1'
  // As that version named and wrote it.
  const remember = async () => {
    const { stdout } = await promisify(execFile)('bash', ['-c', `
      stamp=$(stat -Lc '%d:%i:%s:%y:%z' -- "$1" 2>/dev/null || stat -Lf '%d:%i:%z:%Fm:%Fc' "$1")
      printf '%s|%s|%s|%s|%s' "$2" "$(cd "$(dirname "$1")" && pwd -P)/$(basename "$1")" a.txt 5 "$stamp" | cksum | tr ' ' -`, '-', file, url])
    const job = join(unfinished, stdout.trim())
    await mkdir(join(job, id), { recursive: true })
    await writeFile(join(job, 'begin'), JSON.stringify({ id, partSize: 1048576, parts: 1, uploadId: 'session', downloadUrl: `${url}/d/${id}/a.txt`, expiresAt: 1000 }))
    await writeFile(join(job, 'upload-header'), 'x-upload-id: session\n')
    await writeFile(join(job, id, '1'), 'stored')
  }
  const items = (matchedBy) => [{ kind: 'doc', id: 'other1', matchedBy: 'token' }, { kind: 'doc', id, filename: 'a.txt', matchedBy }]
  // No answer: the file does not go up a second time, and the next run asks again.
  await remember()
  await assert.rejects(start(file))
  assert.deepEqual([seen.begun, seen.sent], [0, 0])
  mine = items('token')
  const { stdout, stderr } = await start(file)
  assert.equal(stdout, `${url}/d/${id}/a.txt\n`)
  assert.match(stderr, /Until Thu 1 Jan/) // from the answer, not from the receipt
  assert.deepEqual([seen.begun, seen.sent], [0, 0])
  assert.deepEqual(await readdir(unfinished), [])

  // Another owner's, or never finished.
  for (const [i, list] of [items('admin'), []].entries()) {
    mine = list
    await remember()
    assert.equal((await start(file)).stdout, `${url}/d/example${i + 1}/a.txt\n`)
  }
})

test('CLI make-room says an upload fits only when it knows the size', async (t) => {
  const { start } = await setup(t, ({ url, send }) => {
    if (url !== '/api/make-room') return false
    send({ fits: true, deleted: [], wouldDelete: [] })
    return true
  })
  for (const flags of [[], ['--dry-run']]) {
    const unknown = (await start('make-room', ...flags)).stderr
    assert.doesNotMatch(unknown, /fits/)
    assert.match(unknown, /size in bytes/)
    assert.match((await start('make-room', '400000000', ...flags)).stderr, /already fits/)
  }
})

test('CLI make-room says when a file is too large for the server', async (t) => {
  const { start } = await setup(t, ({ url, send }) => {
    if (url !== '/api/make-room') return false
    send({ error: 'too_large', max: 419430400, hint: 'split or compress the file.' }, 413)
    return true
  })
  await assert.rejects(start('make-room', '500000000'), { code: 2, stderr: 'docshare: make-room: too_large (max 400.0 MB)\ndocshare: hint: split or compress the file.\n' })
})

test('CLI names every deleted upload, whatever is in its name', async (t) => {
  const evicted = ['clip [1080p].mp4', 'a "b" \\].txt', 'last.txt'].map((filename) => ({ id: 'x', kind: 'doc', filename, size: 1 }))
  const { start } = await setup(t, ({ url, send }) => {
    if (url !== '/api/make-room') return false
    send({ fits: true, deleted: evicted, wouldDelete: [] })
    return true
  })
  assert.equal((await start('make-room', '5')).stderr, 'docshare: deleted: clip [1080p].mp4, a \\"b\\" \\\\].txt, last.txt\n')
})

for (const [tool, options] of TOOLS) test(`${tool} rm says what went with a link to several files, and what is still online`, options, async (t) => {
  const link = 'grouplink1'
  let answer
  const { url, start } = await setup(t, ({ url, body, send }) => {
    if (url === '/api/mine') return send({ items: [['/c/', link], ['/d/', 'member001']].map(([path, id]) => ({ kind: 'doc', id, url: `https://x${path}${id}`, matchedBy: 'token' })) }) ?? true
    if (url !== '/api/delete') return false
    if (JSON.parse(body).id === link) send(...answer)
    else send({ deleted: true, id: 'member001', kind: 'doc' })
    return true
  }, tool)
  answer = [{ deleted: true, id: link, kind: 'doc', files: 2, fileIds: ['member001', 'member002'] }]
  assert.equal((await start('rm', `${url}/c/${link}`)).stdout, `deleted ${link} and its 2 files\n`)
  // The link last, or it would keep files for another link that goes too.
  answer = [{ deleted: true, id: link, kind: 'doc', files: 0, fileIds: [] }]
  const all = await start('rm', tool === 'upload.sh' ? '--all' : '-All')
  assert.deepEqual([all.stdout, all.stderr], [`deleted member001\ndeleted ${link}\n`, ''])
  answer = [{ deleted: true, id: link, kind: 'doc' }] // one file, or an older server
  assert.equal((await start('rm', link)).stdout, `deleted ${link}\n`)

  const stillOnline = ['a "b" ].txt', 'c.txt'].map((filename, i) => ({
    id: `member00${i}`, filename, url: `${url}/d/member00${i}/${encodeURIComponent(filename)}`, reason: i ? 'also in https://x/c/other' : 'could not be deleted',
  }))
  answer = [{ error: 'delete_incomplete', id: link, files: 3, fileIds: ['x', 'y', 'z'], stillOnline, hint: 'Delete the same link again to finish.' }, 500]
  await assert.rejects(start('rm', link), {
    code: 2, stdout: '',
    stderr: `docshare: ${link}: 3 deleted, but still online:\n  ${stillOnline[0].url} (could not be deleted)\n  ${stillOnline[1].url} (also in https://x/c/other)\ndocshare: hint: Delete the same link again to finish.\n`,
  })
})

test('CLI --make-room asks to keep what the same command has uploaded', async (t) => {
  const asked = []
  const { dir, file, start } = await setup(t, ({ url, body, send, seen }) => {
    if (url !== '/api/doc/multipart') return false
    asked.push(JSON.parse(body))
    if (seen.begun < 3) return false
    send({ error: 'storage_full', hint: 'full' }, 507)
    return true
  })
  const files = [file, join(dir, 'b.txt'), join(dir, 'c.txt')]
  for (const f of files) await writeFile(f, f)
  await assert.rejects(start('--make-room', ...files), (e) => e.code === 3 && /storage_full/.test(e.stderr) && !/rerun with --make-room/.test(e.stderr))
  assert.deepEqual(asked.map((b) => b.keep), [[], ['example1'], ['example1', 'example2']])
})

test('CLI --make-room does not ask an older server that would delete the files of this command', async (t) => {
  const asked = []
  const { dir, file, start } = await setup(t, ({ url, body, send, seen }) => {
    if (url === '/api/usage') return send({ daily: {}, storage: {}, admin: false, docMax: 1 }) ?? true
    if (url !== '/api/doc/multipart') return false
    asked.push(JSON.parse(body))
    if (seen.begun !== 3) return false
    send({ error: 'daily_count', used: 10, limit: 10 }, 429)
    return true
  })
  const files = [file, join(dir, 'b.txt'), join(dir, 'c.txt')]
  for (const f of files) await writeFile(f, f)
  const refused = (e) => e.code === 3 && /could also delete files that this command has just uploaded/.test(e.stderr)
  await assert.rejects(start('--together', '--make-room', ...files), refused)
  assert.deepEqual(asked.map((b) => b.makeRoom), [true, undefined, undefined])
  // The next run has only the files of the first one to lose.
  asked.length = 0
  await assert.rejects(start('--together', '--make-room', ...files)) // no link from this small server
  assert.deepEqual(asked.map((b) => b.makeRoom), [undefined])
})

test('CLI sends a still and the picture size with a video', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'docshare-cli-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const file = join(dir, 'clip.mp4')
  await writeFile(file, '\0\0\0\x18ftypmp42\0\0\0\0mp42isom') // enough for file(1) to call it a video
  await writeFile(join(dir, 'ffprobe'), '#!/bin/sh\nprintf "width=640\\nheight=360\\nduration=1.500000\\n"\n', { mode: 0o755 })
  // The still is the time it was asked for: "ffmpeg -v error -ss <time> … <output>".
  await writeFile(join(dir, 'ffmpeg'), '#!/bin/bash\nprintf "%s" "$4" >"${@: -1}"\n', { mode: 0o755 })
  let still, media
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    const send = (value) => res.end(JSON.stringify(value))
    if (req.url === '/api/doc/multipart') return send({ id: 'example1', partSize: 16777216, parts: 1, uploadId: 'session', downloadUrl: `${url}/d/example1/clip.mp4`, expiresAt: 1000 })
    if (req.url.startsWith('/api/doc/poster/')) still = body
    if (req.url === '/api/doc/finalize') media = JSON.parse(body).media
    return send({ etag: 'stored' })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => server.close())
  const url = `http://127.0.0.1:${server.address().port}`
  const { stdout } = await promisify(execFile)('bash', ['skills/docshare/upload.sh', file], {
    env: { PATH: `${dir}:${process.env.PATH}`, HOME: dir, DOCSHARE_ENDPOINT: url, DOCSHARE_OWNER_TOKEN: 'test-owner-token-only' },
    timeout: 10000,
  })
  assert.equal(stdout, `${url}/d/example1/clip.mp4\n`)
  assert.equal(still, '0.5')
  assert.deepEqual(media, { width: 640, height: 360, duration: 1.5 })
})
