import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import worker from '../src/index'
import { makeEnv } from './app-fakes'

const IP = '1.2.3.4'
const OTHER_IP = '5.6.7.8'
const TOKEN = 'agent-token-aaaaaaaaaaaaaaaa'
const OTHER_TOKEN = 'someone-else-bbbbbbbbbbbbbbbb'

type Env = ReturnType<typeof makeEnv>
let env: Env
let clock: number

beforeEach(() => {
  env = makeEnv()
  vi.useFakeTimers({ toFake: ['Date'] })
  clock = Date.parse('2026-03-02T10:00:00Z')
  vi.setSystemTime(clock)
})
afterEach(() => vi.useRealTimers())

// Each request advances the clock a minute so upload order is unambiguous.
async function call(path: string, init: RequestInit & { ip?: string } = {}) {
  clock += 60_000
  vi.setSystemTime(clock)
  const headers = new Headers(init.headers)
  headers.set('cf-connecting-ip', init.ip ?? IP)
  const req = new Request(`https://docs.example${path}`, { ...init, headers })
  return worker.fetch(req, env as never, {} as ExecutionContext)
}

async function upload(name: string, size: number, opts: { token?: string; ip?: string; makeRoom?: boolean } = {}) {
  const headers: Record<string, string> = {
    'content-length': String(size),
    accept: 'application/json',
  }
  if (opts.token) headers['x-owner-token'] = opts.token
  if (opts.makeRoom) headers['x-make-room'] = '1'
  return call(`/upload/${name}`, { method: 'PUT', body: new Uint8Array(size), headers, ip: opts.ip })
}

async function mine(token = TOKEN, ip = IP) {
  const res = await call('/api/mine', { headers: { 'x-owner-token': token }, ip })
  return (await res.json() as { items: Array<{ id: string; filename: string }> }).items
}

describe('upload responses', () => {
  it('returns JSON with the id, raw URL and expiry when asked for JSON', async () => {
    const res = await upload('a.txt', 10, { token: TOKEN })
    expect(res.status).toBe(200)
    const body = await res.json() as Record<string, unknown>
    expect(body.url).toMatch(/^https:\/\/docs\.example\/d\/[A-Za-z0-9]{16}\/a\.txt$/)
    expect(body.rawUrl).toBe(`${body.url}?raw=1`)
    expect(body.expiresAt).toBe(Number(body.uploadedAt) + 24 * 3600 * 1000)
  })

  it('keeps the bare-URL body for plain curl', async () => {
    const res = await call('/upload/a.txt', { method: 'PUT', body: new Uint8Array(5), headers: { 'content-length': '5' } })
    expect(await res.text()).toMatch(/^https:\/\/docs\.example\/d\/\w+\/a\.txt\n$/)
  })
})

describe('daily cap errors', () => {
  it('explain the cap, the reset time and how to make room', async () => {
    for (const n of [1, 2, 3]) expect((await upload(`${n}.txt`, 10, { token: TOKEN })).status).toBe(200)
    const res = await call('/api/doc/presign', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-owner-token': TOKEN },
      body: JSON.stringify({ filename: '4.txt', size: 10 }),
    })
    expect(res.status).toBe(429)
    const body = await res.json() as Record<string, string | number>
    expect(body).toMatchObject({ error: 'daily_count', limit: 3, used: 3, resetsAt: '2026-03-03T00:00:00.000Z' })
    expect(body.hint).toContain('makeRoom')
  })
})

describe('make room', () => {
  it('deletes the oldest own upload when x-make-room is set, and only then', async () => {
    for (const n of [1, 2, 3]) await upload(`${n}.txt`, 10, { token: TOKEN })
    expect((await upload('4.txt', 10, { token: TOKEN })).status).toBe(429)

    const res = await upload('4.txt', 10, { token: TOKEN, makeRoom: true })
    expect(res.status).toBe(200)
    const body = await res.json() as { evicted: Array<{ filename: string }> }
    expect(body.evicted.map((e) => e.filename)).toEqual(['1.txt'])
    expect(res.headers.get('x-docshare-evicted')).toBeTruthy()
    expect((await mine()).map((i) => i.filename)).toEqual(['4.txt', '3.txt', '2.txt'])
  })

  it('leaves the uploads named in keep alone and refuses when only those would help', async () => {
    const ids: string[] = []
    for (const n of [1, 2, 3]) ids.push((await (await upload(`${n}.txt`, 10, { token: TOKEN })).json() as { id: string }).id)
    const begin = (keep: unknown) => call('/api/doc/multipart', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-owner-token': TOKEN },
      body: JSON.stringify({ filename: '4.txt', size: 10, makeRoom: true, keep }),
    })
    const refused = await begin(ids)
    expect(refused.status).toBe(429)
    expect(await refused.json()).toMatchObject({ error: 'daily_count' })
    expect(await mine()).toHaveLength(3)

    const started = await begin([ids[0]])
    expect(started.status).toBe(200)
    expect((await started.json() as { evicted: Array<{ filename: string }> }).evicted.map((e) => e.filename)).toEqual(['2.txt'])
    expect((await mine()).map((i) => i.filename)).toEqual(['3.txt', '1.txt'])
    // How the command line tool knows that it can ask for this.
    expect(await (await call('/api/usage')).json()).toMatchObject({ makeRoomKeeps: true })
  })

  it('deletes no other upload than those the person agreed to', async () => {
    const ids: string[] = []
    for (const n of [1, 2, 3]) ids.push((await (await upload(`${n}.txt`, 10, { token: TOKEN })).json() as { id: string }).id)
    const begin = (evict: unknown) => call('/api/doc/multipart', {
      method: 'POST', headers: { 'content-type': 'application/json', 'x-owner-token': TOKEN },
      body: JSON.stringify({ filename: '5.txt', size: 10, makeRoom: true, evict }),
    })
    // Meanwhile another tab deletes the oldest one and fills the day again.
    await call('/api/delete', { method: 'POST', headers: { 'content-type': 'application/json', 'x-owner-token': TOKEN }, body: JSON.stringify({ id: ids[0] }) })
    await upload('4.txt', 10, { token: TOKEN })
    expect((await begin([ids[0]])).status).toBe(429)
    expect((await mine()).map((i) => i.filename)).toEqual(['4.txt', '3.txt', '2.txt'])
    expect((await begin([ids[1]])).status).toBe(200)
    expect((await mine()).map((i) => i.filename)).toEqual(['4.txt', '3.txt'])
  })

  it('previews without deleting on dryRun', async () => {
    for (const n of [1, 2, 3]) await upload(`${n}.txt`, 10, { token: TOKEN })
    const res = await call('/api/make-room', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-owner-token': TOKEN },
      body: JSON.stringify({ bytes: 10, dryRun: true }),
    })
    const body = await res.json() as { fits: boolean; wouldDelete: Array<{ filename: string }> }
    expect(body.fits).toBe(true)
    expect(body.wouldDelete.map((e) => e.filename)).toEqual(['1.txt'])
    expect(await mine()).toHaveLength(3)
  })

  it('deletes nothing for a file that is too large to upload anyway', async () => {
    for (const n of [1, 2, 3]) await upload(`${n}.txt`, 10, { token: TOKEN })
    const ask = (bytes: number, headers = {}) => call('/api/make-room', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-owner-token': TOKEN, ...headers },
      body: JSON.stringify({ bytes }),
    })
    env.DOC_DAILY_BYTES = env.MAX_TOTAL_BYTES = '9000000000'
    const res = await ask(419_430_401)
    expect(res.status).toBe(413)
    expect(await res.json()).toMatchObject({ error: 'too_large', max: 419_430_400 })
    expect(await mine()).toHaveLength(3)
    // The owner may upload more than others.
    expect((await ask(5_000_000_000, { 'x-admin-key': 'admin-secret' })).status).toBe(200)
    expect((await ask(5_000_000_001, { 'x-admin-key': 'admin-secret' })).status).toBe(413)
    expect((await ask(419_430_400)).status).toBe(200)
    expect(await mine()).toHaveLength(2)
  })

  // Another person's files share the storage cap but are never candidates, and
  // a request that can't succeed must not delete anything.
  it('never touches other owners and deletes nothing when it cannot fit', async () => {
    await upload('mine.bin', 100_000, { token: TOKEN })
    await upload('theirs.bin', 800_000, { token: OTHER_TOKEN, ip: OTHER_IP })
    const res = await call('/api/make-room', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-owner-token': TOKEN },
      body: JSON.stringify({ bytes: 500_000 }),
    })
    expect(res.status).toBe(409)
    const body = await res.json() as { error: string; shortfall: { storageBytes: number } }
    expect(body.error).toBe('cannot_make_room')
    expect(body.shortfall.storageBytes).toBe(300_000)
    expect(await mine()).toHaveLength(1)
    expect(await mine(OTHER_TOKEN, OTHER_IP)).toHaveLength(1)
  })

  it('frees global storage using the caller\'s own files', async () => {
    await upload('old.bin', 400_000, { token: TOKEN })
    await upload('theirs.bin', 500_000, { token: OTHER_TOKEN, ip: OTHER_IP })
    const res = await call('/api/make-room', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-owner-token': TOKEN },
      body: JSON.stringify({ bytes: 300_000 }),
    })
    expect(res.status).toBe(200)
    expect((await res.json() as { deleted: unknown[] }).deleted).toHaveLength(1)
    expect(await mine()).toHaveLength(0)
    expect((await upload('new.bin', 300_000, { token: TOKEN })).status).toBe(200)
  })
})

describe('delete', () => {
  it('deletes by the share URL with HTTP DELETE and refunds the daily quota', async () => {
    const { url } = await (await upload('a.txt', 10, { token: TOKEN })).json() as { url: string }
    const path = new URL(url).pathname
    const res = await call(path, { method: 'DELETE' })
    expect(await res.json()).toMatchObject({ deleted: true, kind: 'doc' })
    expect((await call(path)).status).toBe(410)
    const usage = await (await call('/api/usage')).json() as { daily: { count: number } }
    expect(usage.daily.count).toBe(0)
  })

  it('refunds the charged counter when the owner deletes from another IP', async () => {
    const { id } = await (await upload('a.txt', 10, { token: TOKEN })).json() as { id: string }
    await call('/api/delete', {
      method: 'POST',
      ip: OTHER_IP,
      headers: { 'content-type': 'application/json', 'x-owner-token': TOKEN },
      body: JSON.stringify({ id }),
    })
    const usage = await (await call('/api/usage')).json() as { daily: { count: number } }
    expect(usage.daily.count).toBe(0)
  })

  it('refuses a cross-origin browser DELETE', async () => {
    const { url } = await (await upload('a.txt', 10, { token: TOKEN })).json() as { url: string }
    const res = await call(new URL(url).pathname, { method: 'DELETE', headers: { origin: 'https://evil.example' } })
    expect(res.status).toBe(403)
    expect(await mine()).toHaveLength(1)
  })
})

describe('make room ownership', () => {
  // Untagged uploads are matched to their IP for listing, but that match is too
  // weak to justify deleting them automatically.
  it('never evicts an untagged upload from the same IP', async () => {
    await upload('untagged.bin', 900_000)
    const res = await call('/api/make-room', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-owner-token': TOKEN },
      body: JSON.stringify({ bytes: 500_000 }),
    })
    expect(res.status).toBe(409)
    expect(await (await call('/api/mine')).json()).toMatchObject({ items: [] })
  })

  it('allows an upload without a token but nobody lists or owns it by IP', async () => {
    const res = await upload('untagged.bin', 5)
    expect(res.status).toBe(200)
    expect(await (await call('/api/mine')).json()).toMatchObject({ items: [] })
    expect(await mine(TOKEN)).toEqual([])
    expect(await mine(OTHER_TOKEN, OTHER_IP)).toEqual([])
  })

  it('requires an owner token', async () => {
    const res = await call('/api/make-room', { method: 'POST', body: '{}' })
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({ error: 'owner_token_required' })
  })
})

describe('/api/mine matchedBy', () => {
  it('lists token uploads and never an untagged one from the same address', async () => {
    await upload('untagged.txt', 5)
    await upload('tagged.txt', 5, { token: TOKEN })
    const res = await call('/api/mine', { headers: { 'x-owner-token': TOKEN } })
    const { items } = await res.json() as { items: Array<{ filename: string; matchedBy: string }> }
    expect(Object.fromEntries(items.map((i) => [i.filename, i.matchedBy]))).toEqual({
      'tagged.txt': 'token',
    })
  })
})

async function presign(size: number, headers: Record<string, string> = {}) {
  const res = await call('/api/doc/presign', {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ filename: 'file.bin', size }),
  })
  expect(res.status).toBe(200)
  return await res.json() as { id: string; putUrl: string }
}

async function finalize(id: string, ip = IP) {
  return call('/api/doc/finalize', { method: 'POST', ip, body: JSON.stringify({ id }) })
}

describe('exact upload admission', () => {
  it('does not charge abandoned presigns or refund somebody else when they are deleted', async () => {
    await upload('existing.txt', 10)
    const pending = await Promise.all(Array.from({ length: 5 }, () => presign(20)))
    for (const { id, putUrl } of pending) {
      expect(new URL(putUrl).pathname).toBe(`/bucket/pending/${id}`)
      expect(new URL(putUrl).searchParams.get('X-Amz-SignedHeaders')).toContain('content-length')
      await call('/api/delete', { method: 'POST', body: JSON.stringify({ id }) })
    }
    expect(await (await call('/api/usage')).json()).toMatchObject({ daily: { count: 1, bytes: 10 } })
  })

  it('charges actual bytes to the presigning IP, publishes only after finalize, and is immutable/idempotent', async () => {
    const { id } = await presign(10)
    await env.BUCKET.put(`pending/${id}`, new Uint8Array(40).buffer)
    expect((await call(`/d/${id}/file.bin`)).status).toBe(404)
    expect((await finalize(id, OTHER_IP)).status).toBe(200)
    expect(await (await call('/api/usage')).json()).toMatchObject({ daily: { count: 1, bytes: 40 }, storage: { used: 40 } })
    expect(await (await call('/api/usage', { ip: OTHER_IP })).json()).toMatchObject({ daily: { count: 0, bytes: 0 } })
    await env.BUCKET.put(`pending/${id}`, new Uint8Array(90).buffer)
    expect(await (await finalize(id)).json()).toMatchObject({ size: 40, finalized: true })
    expect((await (await call(`/d/${id}/file.bin`)).arrayBuffer()).byteLength).toBe(40)
    expect(await (await call('/api/usage')).json()).toMatchObject({ daily: { count: 1, bytes: 40 }, storage: { used: 40 } })
  })

  it('serializes concurrent finalizations at the daily count cap', async () => {
    const pending = await Promise.all(Array.from({ length: 6 }, () => presign(10)))
    for (const { id } of pending) await env.BUCKET.put(`pending/${id}`, new Uint8Array(10).buffer)
    const responses = await Promise.all(pending.map(({ id }) => finalize(id)))
    expect(responses.filter((res) => res.status === 200)).toHaveLength(3)
    expect(responses.filter((res) => res.status === 429)).toHaveLength(3)
    expect(await (await call('/api/usage')).json()).toMatchObject({ daily: { count: 3, bytes: 30 }, storage: { used: 30 } })
  })

  it('serializes concurrent one-shot uploads at the daily byte cap and counts actual bodies', async () => {
    env.DOC_DAILY_BYTES = '100'
    const responses = await Promise.all(Array.from({ length: 3 }, () => call('/upload/file.bin', {
      method: 'PUT', headers: { 'content-length': '1', accept: 'application/json' }, body: new Uint8Array(60),
    })))
    expect(responses.filter((res) => res.status === 200)).toHaveLength(1)
    expect(responses.filter((res) => res.status === 429)).toHaveLength(2)
    expect(await (await call('/api/usage')).json()).toMatchObject({ daily: { count: 1, bytes: 60 }, storage: { used: 60 } })
  })

  it('enforces the actual daily byte cap again at finalize', async () => {
    env.DOC_DAILY_BYTES = '100'
    const { id } = await presign(10)
    await env.BUCKET.put(`pending/${id}`, new Uint8Array(101).buffer)
    const res = await finalize(id)
    expect(res.status).toBe(429)
    expect(await res.json()).toMatchObject({ error: 'daily_bytes', used: 0, limit: 100 })
    expect(await env.BUCKET.head(`pending/${id}`)).toBeNull()
    expect(await env.BUCKET.head(`doc/${id}`)).toBeNull()
    expect(await (await call('/api/usage')).json()).toMatchObject({ daily: { count: 0, bytes: 0 } })
  })

  it('serializes different IPs at the global published-file cap', async () => {
    env.MAX_TOTAL_BYTES = '100'
    const pending = await Promise.all([presign(60), presign(60)])
    for (const { id } of pending) await env.BUCKET.put(`pending/${id}`, new Uint8Array(60).buffer)
    const responses = await Promise.all(pending.map(({ id }, index) => finalize(id, index ? OTHER_IP : IP)))
    expect(responses.map((res) => res.status).sort()).toEqual([200, 507])
    expect(await (await call('/api/usage')).json()).toMatchObject({ storage: { used: 60 } })
  })

  it('does not refund daily quota for admin uploads', async () => {
    const { id } = await presign(10, { 'x-admin-key': env.ADMIN_KEY })
    await env.BUCKET.put(`pending/${id}`, new Uint8Array(10).buffer)
    await finalize(id)
    await upload('normal.txt', 20)
    await call('/api/delete', { method: 'POST', body: JSON.stringify({ id }) })
    expect(await (await call('/api/usage')).json()).toMatchObject({ daily: { count: 1, bytes: 20 } })
  })

  it('charges the UTC day the upload is finalized, not the day it was presigned', async () => {
    const { id } = await presign(10)
    await env.BUCKET.put(`pending/${id}`, new Uint8Array(10).buffer)
    clock = Date.parse('2026-03-03T00:00:00Z')
    expect((await finalize(id)).status).toBe(200)
    await call('/api/delete', { method: 'POST', body: JSON.stringify({ id }) })
    expect(await (await call('/api/usage')).json()).toMatchObject({ daily: { count: 0, bytes: 0 } })
  })

  it('receives a slow upload body before joining the ledger queue', async () => {
    const pending = new TransformStream<Uint8Array, Uint8Array>()
    const slow = call('/upload/file.bin', {
      method: 'PUT', headers: { 'content-length': '10', accept: 'application/json' },
      body: pending.readable, duplex: 'half',
    } as RequestInit)
    // Usage must answer while the upload body is still open; before the fix it hangs.
    expect((await call('/api/usage')).status).toBe(200)
    const writer = pending.writable.getWriter()
    await writer.write(new Uint8Array(10))
    await writer.close()
    expect((await slow).status).toBe(200)
  })
})

 describe('admin forced document size override', () => {
  async function forced(size: number, key?: string, force = true) {
    return call('/api/doc/presign', { method: 'POST',
      headers: { 'content-type': 'application/json', ...(key ? { 'x-admin-key': key } : {}) },
      body: JSON.stringify({ filename: 'movie.mp4', size, force }) })
  }
  it('rejects unauthenticated force requests', async () => {
    expect((await forced(2016165423)).status).toBe(403)
    expect((await forced(2016165423, 'wrong-key')).status).toBe(403)
  })
  it('retains the normal admin size cap without force', async () => {
    expect((await forced(2016165423, env.ADMIN_KEY, false)).status).toBe(413)
  })
  it('permits a large admin upload and persists the finalize ceiling', async () => {
    env.MAX_TOTAL_BYTES = '9000000000'
    const response = await forced(2016165423, env.ADMIN_KEY)
    expect(response.status).toBe(200)
    const { id } = await response.json() as { id: string }
    const meta = await env.BUCKET.get(`meta/${id}.json`)
    expect((await meta!.json() as { maxBytes: number }).maxBytes).toBe(5000000000)
  })
  it('does not bypass global storage capacity', async () => {
    expect((await forced(2016165423, env.ADMIN_KEY)).status).toBe(507)
  })
  it('enforces the single PUT ceiling even for admins' , async () => {
    expect((await forced(5000000001, env.ADMIN_KEY)).status).toBe(413)
  })
 })

describe('cross-origin browser requests', () => {
  const evil = { origin: 'https://evil.example' }

  it('rejects cross-origin starts of uploads, collections and OCR', async () => {
    const cases: Array<[string, RequestInit]> = [
      ['/upload/x.txt', { method: 'PUT', body: new Uint8Array(3), headers: { 'content-length': '3', ...evil } }],
      ['/api/upload', { method: 'POST', body: new Uint8Array(3), headers: { 'content-type': 'image/png', ...evil } }],
      ['/api/doc/presign', { method: 'POST', headers: { 'content-type': 'application/json', ...evil }, body: JSON.stringify({ filename: 'a.bin', size: 1 }) }],
      ['/api/doc/multipart', { method: 'POST', headers: { 'content-type': 'application/json', ...evil }, body: JSON.stringify({ filename: 'a.bin', size: 1 }) }],
      ['/api/collection', { method: 'POST', headers: { 'content-type': 'application/json', ...evil }, body: JSON.stringify({ ids: ['aaaaaaaa', 'bbbbbbbb'] }) }],
      ['/api/ocr/aaaaaaaa', { method: 'POST', headers: evil }],
    ]
    for (const [path, init] of cases) {
      expect((await call(path, init)).status, path).toBe(403)
    }
  })

  it('still allows requests with no Origin and same-origin browser requests', async () => {
    expect((await upload('no-origin.txt', 3)).status).toBe(200)
    const same = { origin: 'https://docs.example' }
    const put = await call('/upload/same.txt', {
      method: 'PUT', body: new Uint8Array(3), headers: { 'content-length': '3', ...same },
    })
    expect(put.status).toBe(200)
    const presign = await call('/api/doc/presign', {
      method: 'POST', headers: { 'content-type': 'application/json', ...same },
      body: JSON.stringify({ filename: 'same.bin', size: 1 }),
    })
    expect(presign.status).toBe(200)
    const ocr = await call('/api/ocr/aaaaaaaa', { method: 'POST', headers: same })
    expect(ocr.status).toBe(503) // origin passed; OCR is unconfigured in this env
  })
})

describe('admin password lockout', () => {
  async function adminGet(path: string, key: string | undefined, ip = IP) {
    const headers = new Headers({ 'cf-connecting-ip': ip })
    if (key !== undefined) headers.set('x-admin-key', key)
    const req = new Request(`https://docs.example${path}`, { headers })
    return worker.fetch(req, env as never, {} as ExecutionContext)
  }

  it('answers a wrong password exactly as if none was sent', async () => {
    const none = await adminGet('/api/mine', undefined)
    const wrong = await adminGet('/api/mine', 'wrong-password')
    expect(wrong.status).toBe(none.status)
    expect(await wrong.text()).toBe(await none.text())
    const usageNone = await adminGet('/api/usage', undefined)
    const usageWrong = await adminGet('/api/usage', 'another-wrong')
    expect(usageWrong.status).toBe(usageNone.status)
    expect(await usageWrong.json()).toEqual(await usageNone.json())
  })

  it('locks one address for 10 minutes after 10 wrong passwords, leaving others alone', async () => {
    for (let i = 0; i < 10; i++) {
      const res = await adminGet('/api/usage', `wrong-${i}`)
      expect(res.status).toBe(200)
      expect((await res.json() as { admin: boolean }).admin).toBe(false)
    }
    expect((await adminGet('/api/usage', 'wrong-11')).status).toBe(429)
    expect((await adminGet('/api/mine', 'wrong-12')).status).toBe(429)

    // A right password from another address is never slowed down.
    const other = await adminGet('/api/usage', env.ADMIN_KEY, OTHER_IP)
    expect(other.status).toBe(200)
    expect((await other.json() as { admin: boolean }).admin).toBe(true)

    // The locked address answers 429 for its 10 minutes, then recovers.
    expect((await adminGet('/api/usage', env.ADMIN_KEY)).status).toBe(429)
    vi.setSystemTime(clock + 10 * 60_000)
    const back = await adminGet('/api/usage', env.ADMIN_KEY)
    expect(back.status).toBe(200)
    expect((await back.json() as { admin: boolean }).admin).toBe(true)
  })

  it('does not lock on old failures outside the 10-minute window', async () => {
    for (let i = 0; i < 9; i++) expect((await adminGet('/api/usage', `wrong-${i}`)).status).toBe(200)
    vi.setSystemTime(clock + 10 * 60_000)
    for (let i = 0; i < 9; i++) expect((await adminGet('/api/usage', `later-${i}`)).status).toBe(200)
    const res = await adminGet('/api/usage', env.ADMIN_KEY)
    expect(res.status).toBe(200)
    expect((await res.json() as { admin: boolean }).admin).toBe(true)
  })
})
