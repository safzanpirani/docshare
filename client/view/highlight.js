import hljs from 'highlight.js/lib/common'
import dockerfile from 'highlight.js/lib/languages/dockerfile'
import powershell from 'highlight.js/lib/languages/powershell'
import dos from 'highlight.js/lib/languages/dos'
import nix from 'highlight.js/lib/languages/nix'
import dart from 'highlight.js/lib/languages/dart'
import scala from 'highlight.js/lib/languages/scala'
import elixir from 'highlight.js/lib/languages/elixir'
import protobuf from 'highlight.js/lib/languages/protobuf'
import cmake from 'highlight.js/lib/languages/cmake'
import latex from 'highlight.js/lib/languages/latex'
import glsl from 'highlight.js/lib/languages/glsl'

for (const [name, lang] of Object.entries({ dockerfile, powershell, dos, nix, dart, scala, elixir, protobuf, cmake, latex, glsl })) hljs.registerLanguage(name, lang)

const ALIAS = {
  svelte: 'xml', vue: 'xml', astro: 'xml', mdx: 'markdown', jsonc: 'json', json5: 'json', ndjson: 'json', jsonl: 'json', ipynb: 'json',
  webmanifest: 'json', geojson: 'json', mts: 'typescript', cts: 'typescript', conf: 'ini', cfg: 'ini', env: 'ini', properties: 'ini',
  editorconfig: 'ini', npmrc: 'ini', fish: 'bash', zsh: 'bash', pyw: 'python', pyi: 'python', blood: 'rust', zig: 'rust', cuh: 'cpp',
  cu: 'cpp', metal: 'cpp', frag: 'glsl', vert: 'glsl', wgsl: 'rust', htm: 'xml', plist: 'xml', gitignore: 'plaintext', srt: 'plaintext', vtt: 'plaintext',
}

export function language(ext, name = '') {
  const id = /^dockerfile/i.test(name) ? 'dockerfile' : /^cmakelists/i.test(name) ? 'cmake' : ALIAS[ext] || ext
  return hljs.getLanguage(id) ? id : undefined
}

export function highlight(code, ext, name) {
  const lang = language(ext, name)
  return lang ? hljs.highlight(code, { language: lang, ignoreIllegals: true }).value : undefined
}

// highlight.js returns one string whose spans may cross line ends; close and
// reopen them so every line stands alone.
export function highlightLines(code, ext, name) {
  const html = highlight(code, ext, name)
  if (html === undefined) return undefined
  const open = []
  return html.split('\n').map((line) => {
    const start = open.join('')
    for (const [tag] of line.matchAll(/<span[^>]*>|<\/span>/g)) tag[1] === '/' ? open.pop() : open.push(tag)
    return start + line + '</span>'.repeat(open.length)
  })
}
