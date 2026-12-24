// What a file is, for the page that shows it. Uploads often arrive as
// application/octet-stream (screen recorders, drag-drop from Finder, curl), so
// the extension decides first and the declared type is the fallback.

import {
  MARKDOWN_EXTENSIONS,
  TEXT_EXTENSIONS,
  fileExt,
  mediaKind,
  normalizeContentType,
} from './http'

export type Kind =
  | 'video' | 'audio' | 'image' | 'pdf'
  | 'markdown' | 'csv' | 'json' | 'diff' | 'html' | 'text'
  | 'zip' | 'model' | 'file'

const IMAGE_EXTENSIONS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'bmp', 'svg', 'ico', 'heic', 'heif'])
const ZIP_EXTENSIONS = new Set(['zip', 'apk', 'jar', 'ipa', 'aab', 'xapk', 'whl', 'vsix', 'crx', 'epub', 'cbz'])
const TEXT_KINDS: ReadonlySet<Kind> = new Set(['markdown', 'csv', 'json', 'diff', 'html', 'text'])

export function isTextKind(kind: Kind): boolean {
  return TEXT_KINDS.has(kind)
}

export function kindOf(filename: string, contentType: string): Kind {
  const ext = fileExt(filename)
  const ct = normalizeContentType(contentType)
  if (ext === 'pdf') return 'pdf'
  if (IMAGE_EXTENSIONS.has(ext)) return 'image'
  if (ZIP_EXTENSIONS.has(ext)) return 'zip'
  if (ext === 'glb' || ct === 'model/gltf-binary') return 'model'
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'markdown'
  if (ext === 'csv' || ext === 'tsv') return 'csv'
  if (ext === 'json' || ext === 'geojson' || ext === 'ipynb' || ext === 'webmanifest') return 'json'
  if (ext === 'diff' || ext === 'patch') return 'diff'
  if (ext === 'html' || ext === 'htm') return 'html'
  // `.ts` is TypeScript here, not an MPEG transport stream, whatever the
  // uploader's MIME table says. Known text extensions win over declared types.
  if (TEXT_EXTENSIONS.has(ext)) return 'text'
  const media = mediaKind(filename, contentType)
  if (media) return media
  if (ct.startsWith('image/')) return 'image'
  if (ct === 'application/pdf') return 'pdf'
  if (ct === 'text/markdown') return 'markdown'
  if (ct === 'text/csv') return 'csv'
  if (ct === 'text/html') return 'html'
  if (ct === 'application/json') return 'json'
  if (ct.startsWith('text/') || ct === 'application/xml') return 'text'
  if (ct === 'application/zip') return 'zip'
  return 'file'
}

const NAMES: Record<string, string> = {
  md: 'Markdown', markdown: 'Markdown', mdx: 'MDX', txt: 'Text', text: 'Text', log: 'Log',
  js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', jsx: 'JavaScript',
  ts: 'TypeScript', tsx: 'TypeScript', mts: 'TypeScript', cts: 'TypeScript',
  py: 'Python', rb: 'Ruby', go: 'Go', rs: 'Rust', java: 'Java', kt: 'Kotlin', swift: 'Swift',
  sh: 'Shell script', bash: 'Shell script', zsh: 'Shell script', ps1: 'PowerShell',
  yaml: 'YAML', yml: 'YAML', toml: 'TOML', xml: 'XML', html: 'HTML page', htm: 'HTML page', css: 'CSS',
  diff: 'Diff', patch: 'Patch', apk: 'Android app', ipa: 'iOS app', jar: 'Java archive',
  glb: '3D model', docx: 'Word document', xlsx: 'Excel workbook', pptx: 'PowerPoint deck',
  dmg: 'Mac disk image', exe: 'Windows program', msi: 'Windows installer', ipynb: 'Jupyter notebook',
}
const NOUNS: Partial<Record<Kind, string>> = { video: 'video', audio: 'audio', image: 'image', zip: 'archive', text: 'text' }

// "MP4 video", "Android app", "BIN file" — two or three words for the header.
export function kindLabel(filename: string, kind: Kind): string {
  const ext = fileExt(filename)
  if (Object.hasOwn(NAMES, ext)) return NAMES[ext]
  const noun = NOUNS[kind]
  const hasExt = filename.includes('.') && /^[a-z0-9]{1,8}$/.test(ext)
  if (!noun) return hasExt ? (kind === 'file' ? `${ext.toUpperCase()} file` : ext.toUpperCase()) : 'File'
  return hasExt ? `${ext.toUpperCase()} ${noun}` : noun[0].toUpperCase() + noun.slice(1)
}

export function fmtBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 ** 2) return `${Math.round(bytes / 1024)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

// Time left in words a person would say. The page's script calls the same
// function once a minute, so server and client never disagree on the phrasing.
export function timeLeft(expiresAt: number, now: number): string {
  const mins = Math.floor((expiresAt - now) / 60_000)
  if (mins < 1) return expiresAt > now ? 'less than a minute left' : 'expired'
  if (mins < 90) return `${mins} minute${mins === 1 ? '' : 's'} left`
  const hours = Math.round(mins / 60)
  if (hours < 48) return `${hours} hours left`
  return `${Math.round(hours / 24)} days left`
}
