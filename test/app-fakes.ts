// A fuller in-memory R2 bucket and Worker env, enough to drive src/index.ts's
// routes through app.fetch without a Workers runtime.
import { UploadLedger } from '../src/index'

type Stored = {
  bytes: Uint8Array
  contentType?: string
  customMetadata?: Record<string, string>
  uploaded: Date
  etag: string
}

function objectFor(key: string, s: Stored) {
  return {
    key,
    size: s.bytes.byteLength,
    uploaded: s.uploaded,
    customMetadata: s.customMetadata,
    httpEtag: `"${s.etag}"`,
    writeHttpMetadata(headers: Headers) {
      if (s.contentType) headers.set('content-type', s.contentType)
    },
  }
}

export class MemoryR2 {
  store = new Map<string, Stored>()

  async put(
    key: string,
    value: ArrayBuffer | string | ReadableStream,
    opts?: { httpMetadata?: { contentType?: string }; customMetadata?: Record<string, string> },
  ) {
    const bytes = new Uint8Array(await new Response(value).arrayBuffer())
    this.store.set(key, {
      bytes,
      contentType: opts?.httpMetadata?.contentType,
      customMetadata: opts?.customMetadata,
      uploaded: new Date(),
      etag: bytes.reduce((h, b) => (h * 31 + b) >>> 0, 7).toString(16), // R2's follows the bytes too
    })
  }

  async head(key: string) {
    const s = this.store.get(key)
    return s ? objectFor(key, s) : null
  }

  gets: string[] = []

  async get(key: string, opts?: { range?: { offset?: number; length?: number; suffix?: number } }) {
    this.gets.push(key)
    const s = this.store.get(key)
    if (!s) return null
    const total = s.bytes.byteLength
    const r = opts?.range
    const start = r?.suffix !== undefined ? Math.max(0, total - r.suffix) : r?.offset ?? 0
    if (r && start >= total) throw new Error('get: The requested range is not satisfiable (10039)')
    const bytes = s.bytes.slice(start, r?.length !== undefined ? start + r.length : undefined)
    const text = new TextDecoder().decode(bytes)
    return {
      ...objectFor(key, s),
      ...(r ? { range: { offset: start, length: bytes.byteLength } } : {}),
      body: new Blob([bytes]).stream(),
      text: async () => text,
      json: async () => JSON.parse(text),
      arrayBuffer: async () => bytes.buffer,
    }
  }

  open = new Map<string, { key: string; contentType?: string; parts: Map<number, Uint8Array> }>()

  async createMultipartUpload(key: string, opts?: { httpMetadata?: { contentType?: string } }) {
    const uploadId = `up-${this.open.size + 1}`
    this.open.set(uploadId, { key, contentType: opts?.httpMetadata?.contentType, parts: new Map() })
    return { uploadId }
  }

  resumeMultipartUpload(key: string, uploadId: string) {
    const job = () => {
      const j = this.open.get(uploadId)
      if (!j || j.key !== key) throw new Error('The specified multipart upload does not exist. (10024)')
      return j
    }
    return {
      uploadPart: async (n: number, body: ReadableStream | Uint8Array) => {
        job().parts.set(n, new Uint8Array(await new Response(body as BodyInit).arrayBuffer()))
        return { partNumber: n, etag: `etag-${n}` }
      },
      complete: async (parts: Array<{ partNumber: number; etag: string }>) => {
        const j = job()
        if (parts.some((p) => p.etag !== `etag-${p.partNumber}` || !j.parts.has(p.partNumber))) throw new Error('bad part')
        await this.put(key, await new Blob(parts.map((p) => j.parts.get(p.partNumber) as unknown as ArrayBuffer)).arrayBuffer(), { httpMetadata: { contentType: j.contentType } })
        this.open.delete(uploadId)
      },
      abort: async () => { job(); this.open.delete(uploadId) },
    }
  }

  async delete(key: string) {
    this.store.delete(key)
  }

  async list(opts?: { prefix?: string; cursor?: string; limit?: number }) {
    const limit = opts?.limit ?? 1000
    const keys = [...this.store.keys()].filter((k) => !opts?.prefix || k.startsWith(opts.prefix)).sort()
    const start = opts?.cursor ? Number(opts.cursor) : 0
    const page = keys.slice(start, start + limit)
    const next = start + page.length
    const truncated = next < keys.length
    return {
      objects: page.map((k) => objectFor(k, this.store.get(k)!)),
      truncated,
      cursor: truncated ? String(next) : undefined,
    }
  }
}

// The namespace drives the real ledger queue and storage adapter. Only the
// Cloudflare storage transport is substituted, not the admission logic.
class MemoryDurableStorage {
  store = new Map<string, unknown>()

  async get<T>(key: string): Promise<T | undefined> {
    return this.store.get(key) as T | undefined
  }

  async put(key: string, value: unknown): Promise<void> {
    this.store.set(key, structuredClone(value))
  }

  async list<T>(opts: { prefix?: string; limit?: number; startAfter?: string } = {}): Promise<Map<string, T>> {
    return new Map([...this.store].sort(([a], [b]) => a.localeCompare(b))
      .filter(([key]) => (!opts.prefix || key.startsWith(opts.prefix)) && (!opts.startAfter || key > opts.startAfter))
      .slice(0, opts.limit ?? 1000) as Array<[string, T]>)
  }

  async delete(keys: string[]): Promise<number> {
    let deleted = 0
    for (const key of keys) if (this.store.delete(key)) deleted++
    return deleted
  }
}

const allow = { limit: async () => ({ success: true }) }

export function makeEnv(overrides: Record<string, string> = {}) {
  const env = {
    BUCKET: new MemoryR2(),
    LEDGER: {} as DurableObjectNamespace,
    UPLOAD_LIMITER: allow,
    DOC_LIMITER: allow,
    OCR_LIMITER: allow,
    GEMINI_API_KEY: '',
    GEMINI_MODEL: 'test',
    PUBLIC_ORIGIN: 'https://docs.example',
    TTL_HOURS: '24',
    MAX_UPLOAD_BYTES: '15728640',
    MAX_DOC_BYTES: '419430400',
    MAX_ADMIN_DOC_BYTES: '1572864000',
    DOC_DAILY_COUNT: '3',
    DOC_DAILY_BYTES: '1000000',
    MAX_TOTAL_BYTES: '1000000',
    R2_ACCOUNT_ID: 'acct',
    R2_BUCKET_NAME: 'bucket',
    R2_ACCESS_KEY_ID: 'key',
    R2_SECRET_ACCESS_KEY: 'secret',
    ADMIN_KEY: 'admin-secret',
    ...overrides,
  }
  const storage = new MemoryDurableStorage()
  let ready = Promise.resolve()
  const state = {
    storage,
    blockConcurrencyWhile(fn: () => Promise<void>) { ready = fn(); return ready },
  }
  const ledger = new UploadLedger(state as unknown as DurableObjectState, env as never)
  env.LEDGER = {
    idFromName: () => 'uploads',
    get: () => ({
      async fetch(input: Request | string) {
        await ready
        return ledger.fetch(typeof input === 'string' ? new Request(input) : input)
      },
    }),
  } as unknown as DurableObjectNamespace
  return env
}
