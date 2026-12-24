// Decode text the way it was written. Windows PowerShell's `>` writes UTF-16,
// which would otherwise look binary. Shared with the page script.

export function textEncodingOf(bytes: Uint8Array): 'utf-8' | 'utf-16le' | 'utf-16be' | undefined {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return 'utf-16le'
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'utf-16be'
  // A zero byte near the start means binary, whatever the name says.
  return bytes.subarray(0, 8192).includes(0) ? undefined : 'utf-8'
}

// The first part of a longer file ends mid-line, maybe mid-character: keep
// whole lines, or drop only a broken last character when there is one line.
export function decodeStart(bytes: Uint8Array, complete: boolean): string | undefined {
  const encoding = textEncodingOf(bytes)
  if (!encoding) return undefined
  const text = new TextDecoder(encoding).decode(bytes)
  if (complete) return text
  const end = text.lastIndexOf('\n')
  return end > 0 ? text.slice(0, end + 1) : text.replace(/\uFFFD+$/, '')
}
