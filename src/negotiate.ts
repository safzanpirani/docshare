// One share URL answers two kinds of caller: a person who opens it gets a page,
// everything else (curl, agents, <video src>, unfurlers, downloads) gets the
// file's bytes. This module decides which one a request is.

import { isTextKind, type Kind } from './kind'

type Headers = { get(name: string): string | null }

// Bots that build link cards. They embed a picture or a clip themselves when
// they receive its bytes; for anything else the page's Open Graph tags are the
// only thing they can show.
const UNFURLER = /discordbot|telegrambot|slackbot|twitterbot|facebookexternalhit|facebot|whatsapp|linkedinbot|skypeuripreview|redditbot|mastodon|bluesky|cardyb|embedly|iframely|pinterest|vkshare/i
const EMBEDS_BYTES: ReadonlySet<Kind> = new Set(['video', 'audio', 'image'])

// Every header the answer depends on. A cache that honours Vary keeps the page
// and the bytes apart; one that ignores it is covered by the page being
// `private`, so only the bytes, which also work when opened, can be shared.
export const PAGE_VARY = 'Accept, Sec-Fetch-Dest, User-Agent, Range'

export function wantsPage(headers: Headers, kind: Kind): boolean {
  // Media elements and resumed downloads ask for ranges; a page never does.
  if (headers.get('range')) return false
  if (UNFURLER.test(headers.get('user-agent') || '')) return !EMBEDS_BYTES.has(kind)
  // Browsers say what the response is for. `document` is a tab the user opened;
  // `video`, `image`, `empty` (fetch) and `iframe` all want the file.
  const dest = headers.get('sec-fetch-dest')
  if (dest) return dest === 'document'
  const accept = headers.get('accept') || ''
  // Agents' fetch tools list text/markdown beside text/html. For text they want
  // the text, not a viewer around it.
  if (isTextKind(kind) && accept.includes('text/markdown')) return false
  return accept.includes('text/html')
}

// Was this request made by a person's browser tab? Used for errors, where there
// is no file kind to go by.
export function wantsHtml(headers: Headers): boolean {
  const dest = headers.get('sec-fetch-dest')
  if (dest) return dest === 'document'
  return (headers.get('accept') || '').includes('text/html')
}
