# docshare

Upload a file, get a link that works for 24 hours. A person who opens the link
sees the file in a page made for its kind; `curl`, agents, `<video src>` and link
previews get the bytes from the same link.

| File | What the page shows |
|---|---|
| video, audio | player with speed, frame steps, "Save frame"; waveform for audio |
| images, SVG | fit and zoom, copy the picture |
| PDF | pages with selectable text, large files loaded in parts |
| Markdown | formatted, with the source one click away |
| logs, code, text | numbered lines you can link to (`#L10-L20`), terminal colours, search, "Only matches"; a 300 MB log opens at once with its start and end |
| CSV, JSON, diffs | sortable table, folding tree, changes per file |
| HTML | the page itself in a sandboxed frame with an origin of its own |
| zip, apk, jar | the list of files inside; one file can be opened or saved alone |
| glb | the model in 3D |
| anything else | name, type, size and a download button |

- **Pictures** from the upload page become WebP (or PNG,
  picked on the page), with optional Gemini OCR. Animated GIFs and SVGs are never converted.
- **Other files** (≤ 400 MB) upload in parts of 16 MB. A failed part is sent
  again, and picking the same file again continues an upload that was cut off.
- **Several files** dropped together also get one link for all of them (`/c/<id>`).
- **Folders** are zipped in the browser and upload as one `<folder>.zip`. The CLI
  does the same for `docshare <dir>`: links inside the folder go along as files,
  one that leads out of it stops the upload unless you add `--follow-links`.
- **A link that ended** says whether and when the file expired or was deleted.

Deployed at **docs.safzan.dev** — independent of seeshare (`share.safzan.dev`):
separate Worker, separate R2 bucket, separate bindings.

## Use it (no install required)

Upload any file ≤ 100 MB in one curl — response body is the download URL:

```sh
curl -T myfile.pdf https://docs.safzan.dev/upload/myfile.pdf
```

For files up to 400 MB, upload in parts (`/api/doc/multipart` → `PUT
/api/doc/part/:id/:n` → `/api/doc/finalize`) — the skill below does this for you.

LLMs/agents can read the API spec at <https://docs.safzan.dev/llms.txt>
([llmstxt.org](https://llmstxt.org/) format).

## Install as an agent skill

Via [`vercel-labs/skills`](https://github.com/vercel-labs/skills) — works for
Claude Code, opencode, and the other agents the package supports:

```sh
npx skills add https://github.com/safzanpirani/docshare
```

That drops `skills/docshare/` into your agent's skills directory
(`~/.claude/skills/docshare/` for Claude Code,
`~/.config/opencode/skills/docshare/` for opencode). The agent can then call
`~/.claude/skills/docshare/upload.sh <file>` to upload anything up to
400 MB and get back a download URL. The same script lists (`ls`), deletes
(`rm`), and frees space (`make-room`, or `--make-room` on an upload) among the
uploads made with its owner token, prints JSON with `--json`, and uploads piped
input with `-`. `upload.ps1` is the native Windows PowerShell equivalent.

To point the skill at a self-hosted deployment:

```sh
export DOCSHARE_ENDPOINT=https://your.docshare.example
```

---

## Self-hosting

## Architecture

- **Runtime:** single Cloudflare Worker (Hono). Pages are rendered on the server
  (`src/page.ts`); scripts and libraries (`client/`) are bundled by
  `scripts/build.mjs` into `dist/_a` and served as static assets, which never start
  the Worker. No page loads anything from a third party.
- **Storage:** one R2 bucket `docshare`
  - `img/{id}.{webp,png}` — images, `img/{id}.ocr.json` — OCR sidecars
  - `doc/{id}` — uploaded files (16-char id), `meta/{id}.json` — filename/type/size,
    `poster/{id}.jpg` — a still of a video, when the uploader sent one
  - `pending/{id}` — unconfirmed direct uploads; finalize copies an immutable
    snapshot to `doc/{id}` before the share URL becomes readable
- **TTL:** the Worker refuses a file once its 24 hours are over; the R2 lifecycle
  rule deletes objects > 1 day old (see setup)
- **Large uploads:** an R2 multipart upload through the Worker. Parts stream to
  `doc/{id}`, which stays unreadable until finalize joins them. The older
  presigned S3 PUT (`/api/doc/presign`) still works and needs an R2 S3-API token.
- **R2 operations per view:** a text page reads metadata and the first 256 KB (two
  reads; it was three), other pages read the metadata only and then the file.
  Listing a zip adds one or two small range reads, a waveform one more read.
- **Ended links:** the ledger keeps two timestamps per upload (no name, no owner)
  for 60 days, read only when a link no longer leads to a file.
- **Abuse control:**
  - burst: Cloudflare rate-limit bindings (images 6/60s, docs 2/60s, OCR 3/60s)
  - sustained: one SQLite-backed Durable Object serializes admission, quota
    charges/refunds, deletes, and storage reconciliation. Daily caps count only
    completed documents and their actual bytes (10 docs/day, 1.5 GB/day).
- **Page or bytes** (`src/negotiate.ts`): `Sec-Fetch-Dest: document`, or
  `text/html` in `Accept` where that header is missing, gets the page. Range
  requests, media elements, `fetch`, bots that embed media, and agents that accept
  `text/markdown` get the bytes. The page is `private`, both answers send `Vary`,
  and `?raw=1` / `?dl=1` are always the file.
- **Security:** uploaded bytes never run on this origin. Known media, images and
  plain text are `inline`, the rest is `attachment`; everything carries `nosniff`
  and a policy without scripts. Pages allow scripts from `/_a/` only, so an
  uploaded `.js` cannot load there. HTML previews run under `sandbox` without
  `allow-same-origin` and refuse to open as a tab.

## Setup

```sh
npm install
```

### 1. Create the R2 bucket
```sh
npx wrangler r2 bucket create docshare
```

### 2. Lifecycle rules (enforce the 24h TTL)
Dashboard → R2 → `docshare` → Settings → Object lifecycle rules:
- prefix empty (all objects), action **Delete objects** after **1 day**. Without
  this, uploads are never deleted.
- prefix empty, action **Abort incomplete multipart uploads** after **1 day**. The
  default is 7 days, and unfinished parts take space that no cap counts.

### 3. Bucket CORS (so the browser can PUT direct to R2)
The presigned upload is a cross-origin PUT from `docs.safzan.dev` to the R2 S3
endpoint, so the bucket needs a CORS policy. It's in `cors.json` (wrangler's
`{ "rules": [...] }` schema). Apply it:
```sh
npx wrangler r2 bucket cors set docshare --file cors.json
```

### 4. Durable upload ledger
The `LEDGER` binding and `v1-upload-ledger` SQLite migration in `wrangler.toml`
create the ledger on deployment; no KV namespace is needed. Existing deployments
must cut over at a UTC daily reset, after allowing old presigned URLs to expire
(five minutes without new presigns), so the new daily counters start cleanly.
Old completed files remain readable; unconfirmed old uploads must be restarted.
The ledger initializes published-file storage usage from R2 on first use.

### 5. Account id
Put your Cloudflare account id into `R2_ACCOUNT_ID` in `wrangler.toml`
(`npx wrangler whoami` shows it).

### 6. Secrets
```sh
# R2 S3-API token: dashboard → R2 → Manage R2 API Tokens → Create (Object R/W)
npx wrangler secret put R2_ACCESS_KEY_ID
npx wrangler secret put R2_SECRET_ACCESS_KEY

# Optional — enables image OCR. If unset, /api/ocr returns ocr_disabled.
npx wrangler secret put GEMINI_API_KEY
```

### 7. Deploy
```sh
npm run deploy
```

`scripts/deploy.sh` publishes the committed default branch from max with a token of its own
(`~/.config/docshare/cloudflare.env`); arguments such as `--dry-run` go to `wrangler deploy`.

## Maintenance

Run the complete verification sequence after a dependency update:

```sh
npm ci
npm run check
npm audit
npm audit --omit=dev
dry_run_dir="$(mktemp -d)"
npx wrangler deploy --dry-run --outdir "$dry_run_dir"
```

Upgrade Wrangler and `@cloudflare/workers-types` together. Wrangler declares
the types package as an optional peer dependency. Resolve peer-version conflicts
in `package.json` and the lockfile. Do not bypass them with `--force` or
`--legacy-peer-deps`.

After deployment, verify the homepage and a representative download against the
live domain. Treat dependency audits, deployment output, and live checks as
separate evidence.

## Local development
```sh
cat > .dev.vars <<'EOF'
R2_ACCESS_KEY_ID="..."
R2_SECRET_ACCESS_KEY="..."
GEMINI_API_KEY="..."
PUBLIC_ORIGIN="http://localhost:8787"
EOF
npx wrangler dev --host localhost:8787 --local-protocol http --upstream-protocol http
```
`PUBLIC_ORIGIN` has to be the address you open: links are made from it, and pages
from any other address may not list or delete uploads. Without `--host`, wrangler
passes every request on as one for docs.safzan.dev, and the local page gets 403
`forbidden_origin`. For another port, change it in both places and add `--port`.
For the command line tool set `DOCSHARE_ENDPOINT=http://localhost:8787`.

Everything works against local storage, except the older presigned upload, which
talks to the real R2 S3 endpoint and needs the bucket, token and CORS.

## API

| Route | What |
|---|---|
| `GET /` | the upload page |
| `POST /api/upload` | image: `image/webp` or `image/png` bytes (≤ 15 MB). Returns `{ id, url, format, ... }` |
| `GET /i/:id.{webp,png}` | streams an image |
| `POST /api/ocr/:id` | OCR an image (cached); `ocr_disabled` if no Gemini key |
| `PUT /upload/:filename` | one-shot upload ≤ 100 MB; bare URL back, or JSON `{ id, url, rawUrl, expiresAt, ... }` with `Accept: application/json` |
| `POST /api/doc/multipart` | body as for presign → `{ id, uploadId, partSize, parts, downloadUrl, rawUrl, ... }` |
| `PUT /api/doc/part/:id/:n` | one part (`x-upload-id` header, exact size) → `{ partNumber, etag }` |
| `PUT /api/doc/poster/:id` | optional JPEG still of a video, before finalize (`x-upload-id` header) |
| `POST /api/collection` | body `{ ids }` → `{ id, url, ... }`, one link for 2 to 100 uploads |
| `GET /c/:id` | that link: a page for people, a JSON list for programs |
| `POST /api/doc/presign` | body `{ filename, size, contentType, makeRoom? }` → `{ id, putUrl, downloadUrl, rawUrl, ... }` |
| `POST /api/doc/finalize` | body `{ id, parts?, media? }` — required; `parts` for a part upload, `media: { width, height, duration }` for the page; publishes immutable bytes and enforces actual-size quotas |
| `GET /d/:id/:filename` | the page for a browser tab, the bytes (with ranges) for everything else; `?raw=1` and `?dl=1` are always the bytes |
| `GET /api/info/:id` | metadata for an image or doc |
| `GET /api/mine` | uploads the caller can claim — see Ownership below |
| `POST /api/delete` | body `{ id }` — deletes; the id is the capability. The id of a `/c/` link deletes its files too, except those that another living `/c/` link of the same owner shows and those of other owners; once expired, it deletes only the link. What stays is an error (409) that lists `stillOnline`, each with a `reason` |
| `DELETE /d/:id/:filename`, `DELETE /c/:id`, `DELETE /i/:id.{webp,png}` | same delete, addressed by the share URL |
| `POST /api/make-room` | body `{ bytes, dryRun? }` — deletes the caller's oldest uploads until `bytes` fits |
| `GET /api/usage` | caller's daily quota + the shared storage cap |

Errors are JSON `{ error, hint, ... }` with a stable `error` code. Cap errors
carry the numbers: `daily_count`/`daily_bytes` add `limit`, `used` and
`resetsAt`; `storage_full` adds `used` and `cap`; `rate_limited` adds
`retryAfter` and a `Retry-After` header. `PUT /upload` returns the same code
and hint as plain text. After 10 wrong admin passwords from one address within
10 minutes, that address receives `429 admin_locked` (with `retryAfter`) for
10 minutes; other addresses are unaffected. `forbidden_origin` (403) rejects a
browser request from another site to a route that starts uploads, makes
collections, runs OCR or manages uploads.

### Making room

A full daily cap or storage cap does not have to be a dead end. The caller can
delete its own uploads to free space:

- `POST /api/make-room` with `{ "bytes": <size of the next upload> }` deletes
  the caller's oldest uploads until that upload fits. `"dryRun": true` returns
  the plan (`wouldDelete`) without deleting.
- `"makeRoom": true` on `/api/doc/presign`, or an `x-make-room: 1` header on
  either upload route, does the same inline and lists what it removed in
  `evicted` (and the `x-docshare-evicted` header).

Only uploads made with the caller's `x-owner-token` are candidates. Uploads
made without a token have no owner and are never listed or deleted by IP, and
the admin key does not widen the set. A call without a token gets
`400 owner_token_required`.
For daily caps, only completed docs uploaded today from the caller's IP count,
because only those refund that counter. Presigning without completing an upload
never consumes daily quota. When the caller's uploads cannot free enough, the
request returns `409 cannot_make_room` with the `shortfall` and deletes nothing.

Deleting a doc uploaded today refunds the daily quota to the counter that paid
for it. The refund applies when the caller has the same IP or the same owner
token as the uploader.

### Ownership (`/api/mine`)

Uploads are attributed by an **owner token**: an opaque secret the client mints
once and sends as `x-owner-token` on every upload. The server stores only its
SHA-256, and `/api/mine` returns the uploads whose stored hash matches. An
upload made without a token is still accepted and readable by its link, but it
has no owner: `/api/mine` never lists it and no one can claim or bulk-delete it
by IP. Each item carries `matchedBy` (`token`, or `admin` with the admin key);
clients should bulk-delete only `token` items.

The token exists because IP alone is not an identity: behind CGNAT, a corporate
NAT, or a mobile carrier, unrelated people share a public IP and would otherwise
see — and be able to delete — each other's uploads.

Starting an upload (`PUT /upload/:filename`, `POST /api/upload`,
`/api/doc/presign`, `/api/doc/multipart`), `/api/collection`, `/api/ocr/:id`,
`/api/mine`, `/api/delete`, `/api/make-room` and `DELETE` on share URLs reject
browser requests carrying a cross-origin `Origin` header, so a page a user
happens to visit cannot make their browser start uploads or enumerate their
uploads. Requests with no `Origin` (curl, agents, native apps) are unaffected.

APK downloads use `application/vnd.android.package-archive`.

## Tunables (`wrangler.toml` `[vars]`)

Defaults below are the fallbacks in `src/config.ts`, used when the var is unset.
The values actually deployed live in `wrangler.toml`.

| Var | Default | What |
|---|---|---|
| `TTL_HOURS` | `24` | how long a link works. The R2 lifecycle rule deletes the bytes — keep in sync. |
| `SITE_NAME` | `docshare` | the name on pages and link cards |
| `MAX_UPLOAD_BYTES` | 15 MB | image cap, per encoded image; PNG is downscaled to fit |
| `MAX_DOC_BYTES` | 100 MB | doc cap (deployed: 400 MB) |
| `MAX_ADMIN_DOC_BYTES` | 5 GB | doc cap for requests carrying the admin key (R2 single-PUT ceiling) |
| `DOC_DAILY_COUNT` | `10` | docs per IP per day |
| `DOC_DAILY_BYTES` | 1.5 GB | doc bytes per IP per day |
| `MAX_TOTAL_BYTES` | 9 GB | global published-file byte cap; excludes staging and sidecars |

## Tests

```sh
npm run build       # client/ → dist/_a and src/generated.ts; the others run it first
npm run typecheck   # tsc --noEmit
npm test            # vitest — quotas, storage counter, headers, ids, routes, pages
npm run check       # both; this is what CI runs
```

The suite covers the accounting logic (daily quota charge/refund, the global
storage counter and its cron reconciliation), the header/filename/range helpers,
ownership matching, the make-room planner, and the upload/delete/make-room
routes end to end, including concurrent admission and PNG dimension fallback.
It uses in-memory durable-storage/R2 fakes (`test/fakes.ts`, `test/app-fakes.ts`)
without a Workers runtime or network.

## Known limitations

- **Direct-upload staging is temporary, not published storage.** Signed PUTs
  bind `Content-Length` to the declared size; changing it invalidates the URL.
  Finalize checks the actual R2 object size and the exact daily/storage counters,
  then publishes a snapshot that cannot be overwritten by the upload URL.
  Pending bytes, unfinished parts and metadata/OCR/poster sidecars are not included in `MAX_TOTAL_BYTES`;
  abandoned or replayed staging uploads remain until the R2 lifecycle deletes
  them. The published-file cap is not a hard cap on physical R2 billing usage.
- **Two files can start per minute.** Dropping more waits for the next minute
  (`DOC_LIMITER`); converted pictures have their own limit of six.
- **PNG resizing changes dimensions.** Encoding remains PNG, but large images
  are downscaled to fit 15 MB rather than rejected. Select WebP if preserving
  more pixels matters more than lossless encoding.
- **Quotas are format-blind.** Stored file byte caps count bytes regardless of
  format. PNG generally uses more storage than WebP; images are not charged
  against the daily document quota.

### Owner-only large uploads

With the default `MAX_ADMIN_DOC_BYTES = 5000000000`, any authenticated admin upload (`DOCSHARE_ADMIN_KEY`, or for docs.safzan.dev `~/.config/docshare/admin-key`, mode `0600`) can go up to 5,000,000,000 bytes (the R2 single-PUT ceiling). Passing `--force` (PowerShell: `-Force`) raises the ceiling to 5,000,000,000 bytes on instances whose `MAX_ADMIN_DOC_BYTES` is configured lower. Non-admin requests are rejected. Global storage capacity, expiry, and finalization size validation remain enforced. Presigned files over 100 MB finalize via R2 server-side S3 `CopyObject`, and browser folder ZIP packing stays under classic 32-bit ZIP (< 4 GiB). Never put a real key in shell history.
