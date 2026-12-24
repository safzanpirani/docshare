// The parts of the page script that only compute: parsers and formatters.
import { describe, expect, it } from 'vitest'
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
import { toPngBlob } from '../client/up/images.js'

describe('kindOf', () => {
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
  const blob = await toPngBlob(original, 4096, 4096)
  delete (globalThis as { document?: unknown }).document
  expect(blob.type).toBe('image/png')
  expect(blob.size).toBeLessThanOrEqual(15 * 1024 * 1024)
  expect(sizes.length).toBeGreaterThan(1)
  expect(draws.every((d) => d === original)).toBe(true)
})
