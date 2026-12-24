import DOMPurify from 'dompurify'
import { marked } from 'marked'
import { el } from '../ui.js'
import { highlight } from './highlight.js'

const slug = (s) => s.toLowerCase().trim().replace(/[^\p{L}\p{N}\s-]/gu, '').replace(/\s/g, '-')

// Pictures elsewhere on the web are not loaded: that would tell their host who
// reads this file. The address is set aside before the browser sees it.
const away = (src) => !/^(data:|blob:)/.test(src) && !src.startsWith(`${location.origin}/`)
DOMPurify.addHook('afterSanitizeAttributes', (node) => {
  if (node.nodeName !== 'IMG' || !away(node.getAttribute('src') || '')) return
  node.setAttribute('data-src', node.getAttribute('src') || '')
  for (const a of ['src', 'srcset']) node.removeAttribute(a)
})

export function markdown(text) {
  // YAML front matter is data about the page, not part of it.
  text = text.replace(/^---\n[\s\S]*?\n---\n/, (m) => (/^[\w-]+:/m.test(m) ? '' : m))
  const root = el('article', { class: 'md' })
  root.append(DOMPurify.sanitize(marked.parse(text, { gfm: true }), {
    RETURN_DOM_FRAGMENT: true, FORBID_TAGS: ['style', 'form', 'button', 'select', 'textarea'], FORBID_ATTR: ['style'],
  }))
  const used = {}
  for (const h of root.querySelectorAll('h1,h2,h3,h4,h5,h6')) {
    const id = slug(h.textContent)
    used[id] = (used[id] ?? -1) + 1
    h.id = used[id] ? `${id}-${used[id]}` : id
  }
  for (const code of root.querySelectorAll('pre code')) {
    const html = code.textContent.length < 200_000 && highlight(code.textContent, (/language-([\w+#-]+)/.exec(code.className) || [])[1] || '')
    if (html) code.innerHTML = html // highlight.js escapes the code
  }
  for (const a of root.querySelectorAll('a[href]')) {
    if (a.getAttribute('href').startsWith('#')) continue
    a.target = '_blank'
    a.rel = 'noopener noreferrer'
  }
  for (const img of root.querySelectorAll('img[data-src]')) {
    const src = img.dataset.src
    const label = img.alt || src.split('/').pop() || 'picture'
    img.replaceWith(!/^https?:/.test(src) ? label : img.closest('a') ? label : el('a', { href: src, target: '_blank', rel: 'noopener noreferrer' }, label))
  }
  for (const t of root.querySelectorAll('table')) { const box = el('div', { class: 'table' }); t.replaceWith(box); box.append(t) }
  return { node: root, shown: () => { const id = decodeURIComponent(location.hash.slice(1)); if (id) root.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView() } }
}
