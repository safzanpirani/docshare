// Builds the browser side: client/*.js and the libraries they use, bundled into
// dist/_a (served by Cloudflare as static files, so they never touch the
// Worker), plus src/generated.ts, which tells the Worker their hashed names and
// carries the page styles it prints inline.
//
// `wrangler dev`, `wrangler deploy`, `npm run check` all run this first.

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build, transform } from 'esbuild'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const require = createRequire(import.meta.url)
const out = join(root, 'dist/_a')
mkdirSync(out, { recursive: true })

// `import url from 'url:package/file'` copies the file and yields its address.
const urlImports = {
  name: 'url-imports',
  setup(b) {
    b.onResolve({ filter: /^url:/ }, (a) => ({ path: join(root, 'node_modules', a.path.slice(4)), namespace: 'url' }))
    b.onLoad({ filter: /.*/, namespace: 'url' }, (a) => ({ contents: readFileSync(a.path), loader: 'file' }))
  },
}

const pdfRoot = dirname(require.resolve('pdfjs-dist/package.json'))
const pdfVersion = require('pdfjs-dist/package.json').version

const result = await build({
  absWorkingDir: root,
  entryPoints: ['client/view.js', 'client/app.js'],
  outdir: out,
  bundle: true,
  splitting: true,
  format: 'esm',
  target: ['es2022', 'chrome109', 'firefox115', 'safari16.4'],
  minify: true,
  entryNames: '[name]-[hash]',
  chunkNames: '[name]-[hash]',
  assetNames: '[name]-[hash]',
  publicPath: '/_a/',
  legalComments: 'linked',
  metafile: true,
  write: false,
  logLevel: 'warning',
  define: { PDF_FILES: JSON.stringify(`/_a/pdf-${pdfVersion}/`) },
  plugins: [urlImports],
})
const fontBytes = readFileSync(join(root, 'client/font/bricolage.woff2'))
const font = `bricolage-${createHash('sha256').update(fontBytes).digest('hex').slice(0, 8)}.woff2`
// Fonts and character maps for PDFs that do not embed their own.
const files = new Map(result.outputFiles.map((f) => [f.path.slice(out.length + 1), f.contents]))
files.set(font, fontBytes)
for (const dir of ['cmaps', 'standard_fonts', 'wasm']) {
  for (const name of readdirSync(join(pdfRoot, dir))) {
    if (!/quickjs|_nowasm/.test(name)) files.set(`pdf-${pdfVersion}/${dir}/${name}`, readFileSync(join(pdfRoot, dir, name)))
  }
}
// Names carry a hash or a version, so an existing file is already right. Only
// writing what is missing lets a dev server and a test run build side by side.
for (const [name, contents] of files) {
  const path = join(out, name)
  if (existsSync(path)) continue
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, contents)
}
for (const name of readdirSync(out)) {
  if (![...files.keys()].some((f) => f.split('/')[0] === name)) rmSync(join(out, name), { recursive: true, force: true })
}
const put = (path, text) => { if (!existsSync(path) || readFileSync(path, 'utf8') !== text) writeFileSync(path, text) }
put(join(root, 'dist/_headers'), `/_a/*
  Cache-Control: public, max-age=31536000, immutable
  X-Content-Type-Options: nosniff
`)

const outputs = result.metafile.outputs
const chunk = {}
for (const [file, info] of Object.entries(outputs)) if (info.entryPoint) chunk[info.entryPoint.replace('client/', '')] = file
const address = (file) => file.replace(/^dist/, '')
const assets = { 'view.js': address(chunk['view.js']), 'app.js': address(chunk['app.js']) }
// A page names every script its kind of file needs, so the browser fetches them
// side by side instead of discovering them one import at a time.
const needs = (...names) => {
  const all = new Set()
  const add = (file) => { if (!all.has(file)) { all.add(file); for (const i of outputs[file].imports) if (i.kind === 'import-statement') add(i.path) } }
  for (const n of ['view.js', ...names]) add(chunk[n])
  all.delete(chunk['view.js'])
  return [...all].map(address)
}
const preload = {
  video: needs('view/media.js'), audio: needs('view/media.js'), image: needs('view/image.js'), pdf: needs('view/pdf.js'), zip: needs('view/zip.js'),
  model: needs('view/model.js'), file: needs('view/text.js'), text: needs('view/text.js', 'view/highlight.js'), html: needs('view/text.js'),
  markdown: needs('view/text.js', 'view/markdown.js'), csv: needs('view/text.js', 'view/table.js'), json: needs('view/text.js', 'view/json.js'), diff: needs('view/text.js', 'view/diff.js'),
}
async function css(name) {
  const { code } = await transform(readFileSync(join(root, 'client', name), 'utf8').replace('url(FONT)', `url(/_a/${font})`), { loader: 'css', minify: true, target: ['chrome109', 'safari16.4'] })
  const text = code.trim()
  return { text, hash: `sha256-${createHash('sha256').update(text).digest('base64')}` }
}
const page = await css('page.css')
const app = await css('app.css')
put(join(root, 'src/generated.ts'), `// Written by scripts/build.mjs. Do not edit, not in git.
export const ASSETS = ${JSON.stringify(assets, null, 2)} 
export const PRELOAD: Record<string, string[]> = ${JSON.stringify(preload)}
export const PAGE_CSS = ${JSON.stringify(page.text)}
export const PAGE_CSS_HASH = ${JSON.stringify(page.hash)}
export const APP_CSS = ${JSON.stringify(app.text)}
export const APP_CSS_HASH = ${JSON.stringify(app.hash)}
`)
