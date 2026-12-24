// Terminal colours. Styles carry over line ends, so lines are read in order.
const ESC = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
const esc = (s) => s.replace(/[&<>]/g, (c) => (c === '&' ? '&amp;' : c === '<' ? '&lt;' : '&gt;'))

export const hasAnsi = (s) => s.includes('\x1b[')
export const stripAnsi = (s) => (s.includes('\x1b') ? s.replace(ESC, '') : s)

// The page knows eight colours. The 256-colour and RGB forms map to the nearest.
function nearest(r, g, b) {
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  if (max - min < 40) return max < 150 ? 0 : 7
  const cut = min + (max - min) * 0.55
  return [0, 1, 2, 3, 4, 5, 6, 7][(r > cut) | ((g > cut) << 1) | ((b > cut) << 2)]
}
function from256(n) {
  if (n < 16) return n % 8
  if (n > 231) return n < 244 ? 0 : 7
  n -= 16
  return nearest((n / 36 | 0) * 51, (n / 6 | 0) % 6 * 51, n % 6 * 51)
}

export function applySgr(state, params) {
  const p = params.split(/[;:]/).map(Number)
  for (let i = 0; i < p.length; i++) {
    const n = p[i]
    if (!n) state = { on: 0 }
    else if (n === 38 || n === 48) {
      const color = p[i + 1] === 5 ? from256(p[i + 2]) : nearest(p[i + 2], p[i + 3], p[i + 4])
      i += p[i + 1] === 5 ? 2 : 4
      state = { ...state, [n === 38 ? 'f' : 'b']: color }
    } else if (n < 10) state = { ...state, on: state.on | (1 << n) }
    else if (n === 22) state = { ...state, on: state.on & ~6 }
    else if (n > 22 && n < 30) state = { ...state, on: state.on & ~(1 << (n - 20)) }
    else if (n >= 30 && n < 38) state = { ...state, f: n - 30 }
    else if (n === 39) state = { ...state, f: undefined }
    else if (n >= 40 && n < 48) state = { ...state, b: n - 40 }
    else if (n === 49) state = { ...state, b: undefined }
    else if (n >= 90 && n < 98) state = { ...state, f: n - 90 }
    else if (n >= 100 && n < 108) state = { ...state, b: n - 100 }
  }
  return state
}

function classes(s) {
  let c = ''
  for (const n of [1, 2, 3, 4, 7, 9]) if (s.on & (1 << n)) c += ` a${n}`
  if (s.f !== undefined) c += ` f${s.f}`
  if (s.b !== undefined) c += ` b${s.b}`
  return c.slice(1)
}

export function ansiLines(lines) {
  let state = { on: 0 }
  return lines.map((line) => {
    let out = '', at = 0
    const put = (text) => { if (text) { const c = classes(state); out += c ? `<span class="${c}">${esc(text)}</span>` : esc(text) } }
    if (!line.includes('\x1b')) { put(line); return out }
    ESC.lastIndex = 0
    for (let m; (m = ESC.exec(line));) {
      put(line.slice(at, m.index))
      at = m.index + m[0].length
      if (/^\x1b\[[\d;:]*m$/.test(m[0])) state = applySgr(state, m[0].slice(2, -1))
    }
    put(line.slice(at))
    return out
  })
}
