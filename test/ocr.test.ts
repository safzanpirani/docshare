import { afterEach, describe, expect, it, vi } from 'vitest'
import { runOcr } from '../src/ocr'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks() })

describe('runOcr', () => {
  it('sends the API key in the x-goog-api-key header, not in the URL', async () => {
    const calls: { url: string; init?: RequestInit }[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init })
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: 'hello' }] } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    }))
    const text = await runOcr(new ArrayBuffer(4), 'image/webp', 'secret-key-123', 'gemini-3.1-flash-lite')
    expect(text).toBe('hello')
    expect(calls).toHaveLength(1)
    const { url, init } = calls[0]
    expect(url).not.toContain('secret-key-123')
    expect(new URL(url).searchParams.has('key')).toBe(false)
    expect(new Headers(init?.headers).get('x-goog-api-key')).toBe('secret-key-123')
  })

  it('gives up when Gemini does not answer', async () => {
    const limit = vi.spyOn(AbortSignal, 'timeout').mockImplementation(() => AbortSignal.abort(new Error('timed out')))
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      init?.signal?.throwIfAborted()
      return Response.json({ candidates: [{ content: { parts: [{ text: 'late' }] } }] })
    }))
    await expect(runOcr(new ArrayBuffer(4), 'image/webp', 'key', 'model')).rejects.toThrow('timed out')
    expect(limit.mock.calls[0][0]).toBeLessThan(120_000)
  })
})
