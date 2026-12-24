import { el } from '../ui.js'

export function parseDiff(text) {
  const files = [], intro = []
  let file, a = 0, b = 0, left = 0, right = 0
  for (const line of text.split('\n').map((l) => l.replace(/\r$/, ''))) {
    // Inside a hunk the counts decide, so a deleted "-- x" line is no header.
    if (file && (left > 0 || right > 0)) {
      const c = line[0]
      if (c === '+') { file.rows.push(['add', '', b++, line.slice(1)]); right--; file.plus++; continue }
      if (c === '-') { file.rows.push(['del', a++, '', line.slice(1)]); left--; file.minus++; continue }
      if (c === '\\') { continue }
      if (c === ' ' || line === '') { file.rows.push(['', a++, b++, line.slice(1)]); left--; right--; continue }
    }
    const hunk = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)/.exec(line)
    if (hunk && file) {
      a = +hunk[1]; left = hunk[2] === undefined ? 1 : +hunk[2]; b = +hunk[3]; right = hunk[4] === undefined ? 1 : +hunk[4]
      file.rows.push(['hunk', '', '', hunk[5] || `Line ${b}`])
    } else if (line.startsWith('diff --git ')) {
      file = { name: line.slice(11).replace(/^"?a\/(.*?)"? "?b\/.*$/, '$1'), rows: [], plus: 0, minus: 0, git: true }
      files.push(file)
    } else if (line.startsWith('--- ')) {
      if (!file?.git || file.rows.length) { file = { name: '', rows: [], plus: 0, minus: 0 }; files.push(file) }
      file.old = line.slice(4).split('\t')[0].replace(/^a\//, '')
    } else if (line.startsWith('+++ ') && file) {
      const name = line.slice(4).split('\t')[0].replace(/^b\//, '')
      file.name = name === '/dev/null' ? file.old : name
      if (name === '/dev/null') file.what = 'deleted'
      else if (file.old === '/dev/null') file.what = 'new'
    } else if (file && /^rename from /.test(line)) file.from = line.slice(12)
    else if (file && /^rename to /.test(line)) { file.name = line.slice(10); file.what = `renamed from ${file.from}` }
    else if (file && /^(Binary files|GIT binary)/.test(line)) file.what = 'binary'
    else if (!file) intro.push(line)
    // Several commits in one patch: the next message starts a new intro.
  }
  return { files, intro: intro.join('\n').trim() }
}

export function diff(text) {
  const { files, intro } = parseDiff(text)
  if (!files.length) throw new Error('not a unified diff')
  const root = el('div', { class: 'diff' })
  if (intro) root.append(el('pre', {}, intro))
  let shown = 0
  for (const f of files) {
    const body = el('div', { class: 'code' })
    const box = el('details', {}, el('summary', {}, el('span', {}, f.name + (f.what ? ` (${f.what})` : '')),
      f.plus > 0 && el('span', { class: 'plus' }, `+${f.plus}`), f.minus > 0 && el('span', { class: 'minus' }, `−${f.minus}`)), body)
    const fill = () => {
      if (body.childElementCount) return
      const part = document.createDocumentFragment()
      for (const [kind, a, b, line] of f.rows) {
        part.append(kind === 'hunk' ? el('div', { class: 'hunk' }, line)
          : el('div', { class: `r ${kind}` }, el('i', {}, String(a)), el('i', {}, String(b)), el('span', {}, line || ' ')))
      }
      body.append(part)
    }
    box.addEventListener('toggle', () => { if (box.open) fill() })
    // Generated files and very long diffs start closed.
    if (f.rows.length && f.rows.length < 600 && shown < 4000) { shown += f.rows.length; box.open = true; fill() }
    root.append(box)
  }
  const plus = files.reduce((n, f) => n + f.plus, 0), minus = files.reduce((n, f) => n + f.minus, 0)
  return { node: root, tools: [el('output', {}, `${files.length} file${files.length === 1 ? '' : 's'} `, el('span', { class: 'plus' }, `+${plus} `), el('span', { class: 'minus' }, `−${minus}`))] }
}
