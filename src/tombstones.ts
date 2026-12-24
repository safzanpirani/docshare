// When an upload ends, its bytes and metadata vanish from R2 and the link can
// no longer say why it stopped working. The ledger keeps one small row per
// upload (two timestamps, no name, no owner) so the page can.

const PREFIX = 'gone:'
const KEEP_MS = 60 * 24 * 3600 * 1000
const PRUNE_EVERY_MS = 24 * 3600 * 1000

export type Tombstone = { uploadedAt: number; expiresAt: number; deletedAt?: number }

type Store = Pick<DurableObjectStorage, 'get' | 'put' | 'list' | 'delete'>

export async function rememberUpload(store: Store | undefined, id: string, uploadedAt: number, expiresAt: number): Promise<void> {
  if (store && expiresAt) await store.put(PREFIX + id, { uploadedAt, expiresAt } satisfies Tombstone)
}

export async function rememberDelete(store: Store | undefined, id: string, uploadedAt: number, now: number): Promise<void> {
  if (!store) return
  const known = await store.get<Tombstone>(PREFIX + id)
  await store.put(PREFIX + id, { uploadedAt, expiresAt: now, ...known, deletedAt: now } satisfies Tombstone)
}

export function recall(store: Store, id: string): Promise<Tombstone | undefined> {
  return store.get<Tombstone>(PREFIX + id)
}

// Once a day is plenty for rows that live two months.
export async function pruneTombstones(store: Store, now: number): Promise<void> {
  if (now - ((await store.get<number>('gonePrunedAt')) ?? 0) < PRUNE_EVERY_MS) return
  await store.put('gonePrunedAt', now)
  let startAfter: string | undefined
  for (;;) {
    const page: Map<string, Tombstone> = await store.list<Tombstone>({ prefix: PREFIX, limit: 128, startAfter })
    if (!page.size) return
    const old = [...page].filter(([, t]) => t.expiresAt < now - KEEP_MS).map(([key]) => key)
    if (old.length) await store.delete(old)
    startAfter = [...page.keys()].at(-1)
  }
}
