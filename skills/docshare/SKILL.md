---
name: docshare
description: Upload files, piped output or images to docshare (default https://docs.safzan.dev) for a 24 h share URL and a docshare://<id> address; open an address, list, delete or make room among your uploads. Use when sharing a file with another LLM/agent or remote tool, the user says "upload this", "give me a link to this file", "docshare it", "share this with the other agent", or an upload fails on a daily or storage limit. Files up to 400 MB (5 GB with the admin key); URLs render in a browser and serve raw bytes to curl.
---

# docshare

Upload a file and get back a short URL that any person, LLM, or agent can
fetch. Everything auto-deletes after 24 hours.

## Commands

Try `docshare` first: it is on PATH wherever the launcher is installed (a
one-line wrapper around the script, `docshare.cmd` on Windows). Otherwise run
the script next to this file: `upload.sh` (macOS, Linux, WSL, git-bash) or
`upload.ps1` (native Windows PowerShell). Both take the same commands. On
Windows the switches are PowerShell style (`-Json`, `-Raw`, `-MakeRoom`).

```bash
docshare report.pdf                 # prints the share URL and its docshare://<id> address
docshare a.log b.log c.png          # one URL per line, in order
docshare --together a.mp4 b.mp4     # one link that shows all of them
docshare ./build/                   # a directory uploads as build.zip, links inside it as the files they lead to
docshare --follow-links ./out/      # needed when links lead out of the directory: sends those files as well
some-cmd 2>&1 | docshare - -n build.log   # upload piped output
docshare --raw notes.md             # URL with ?raw=1, for another agent to read
docshare --json dist.zip            # {"id","address","url","rawUrl","filename","size","expiresAt"}
docshare --make-room big.zip        # if a limit blocks it, delete your oldest uploads first

docshare ls                         # your uploads: id, size, time left, name, URL, address
docshare open docshare://<id>       # URL, name, size, expiry, live/expired (read only); --browser opens it
docshare rm <address-url-or-id>...  # delete specific uploads; a --together link goes with its files (see below)
docshare rm --all                   # delete every upload made with your token
docshare usage                      # today's quota and service storage
docshare make-room 50000000 --dry-run   # what would be deleted to fit 50 MB
```

```powershell
powershell -ExecutionPolicy Bypass -File "$HOME\.claude\skills\docshare\upload.ps1" C:\path\to\file
# same subcommands: ls, rm, usage, make-room (not open or addresses); switches: -Raw -Json -MakeRoom -FollowLinks -Quiet -All -DryRun
# no part upload, --together or --browser there yet; piped input: use -Stdin -Name build.log (Windows PowerShell 5.1 rejects a bare '-')
```

Stdout carries only results (URLs or JSON). Progress and errors go to stderr,
with one closing line that says what a person sees at the link and until when.

Files upload in parts. If the connection breaks for good, run the same command
again: it continues where it stopped.

Every upload has an address, `docshare://<id>`, to cite in notes, commits or
messages. At a terminal the upload prints it beside the URL; when stdout is
captured (`url=$(docshare f)`) stdout stays just the URL and the address goes
to stderr. `docshare open <address>` (or bare `docshare <address>`) resolves it
to the share URL with name, size and expiry, and never writes; `rm` takes it
too. A malformed address exits 64; an upload that is gone exits 66.

| Exit | Meaning | What to do |
|---|---|---|
| 0 | success | |
| 2 | network or server error | read the stderr line; retry once |
| 3 | a daily/storage cap or rate limit refused it | see "When an upload is refused" |
| 64 | bad arguments or malformed address | check `--help` |
| 65 | an empty file or folder, or a link that leads out of the folder; nothing of it was sent | read the stderr line; add `--follow-links` only if the user wants the linked files shared too |
| 66 | file not found, or no such upload for `open` | fix the path; the upload expired or was deleted |

## Which URL to hand over

- **A human** gets the plain URL, for every kind of file, video included. It opens
  a page with a player, the picture, the PDF, formatted Markdown, a log with
  colours and search, a table, a JSON tree, a diff, an HTML preview, the contents
  of a zip or apk, or a 3D model. Add `#L120` or `#L120-L140` to point at lines of
  a text file. Do not hand a person the `?raw=1` URL.
- **Another agent that should read the contents** gets the `--raw` URL
  (`?raw=1`), so it receives the text instead of the HTML viewer.
- **A binary download**: append `?dl=1` to force a download in browsers.
  `.apk` files are served as `application/vnd.android.package-archive`, so
  Android installs them.

curl, `<video src>` and agents fetching the plain URL always get the raw bytes,
with Range support, so the plain URL also works for programmatic fetches. A
link that ended answers 410 and says when the file expired or was deleted.

Reply with **just the URL on its own line** so it can be copied. Mention the
24 h expiry only if the user seems unaware of it.

## When an upload is refused (exit 3)

The stderr line names the limit, and the numbers behind it:

- `daily_count` / `daily_bytes`: the per-IP daily cap (10 uploads, 1.5 GB).
  It resets at 00:00 UTC.
- `storage_full`: the service-wide storage cap.
- `rate_limited`: the burst limit of 2 uploads per minute. The script
  already waits it out and retries, so this rarely surfaces.

To get past a cap, delete your own older uploads:

1. `docshare make-room <bytes> --dry-run` shows what would go. Pass the size
   of the file you want to upload.
2. If the user is fine losing those, rerun the upload with `--make-room`. It
   deletes the oldest uploads that free enough space and reports them on stderr.
   Or pick files yourself with `docshare ls` and `docshare rm`.

Deleting a file uploaded today from the same network refunds that day's quota.
Make-room considers only uploads made with this machine's owner token. When
those are not enough, it deletes nothing and says so (`cannot_make_room`).

`rm` on a `--together` link deletes its files too. A file stays when another
`--together` link that still works shows it, or when somebody else uploaded it;
a link that has expired deletes only itself. `rm` then names each file that is
still online with the reason and exits 2: delete those by their own URL if the
user wants them gone.

Deleting is irreversible. Before `--make-room`, `rm --all`, or `rm` on files
you did not upload in this session, confirm with the user, unless they
already told you to free space.

## Ownership

The script creates an owner token once in `~/.config/docshare/owner-token`
(mode 600) and sends it with every request. The server stores only its hash.
The token is what lets `ls`, `rm --all`, and `make-room` find your uploads
later. Keep it private. `DOCSHARE_OWNER_TOKEN` overrides it.

Uploads made without an owner token (a plain `curl`, or the web UI before it
minted one) have no owner, so `ls` never lists them. `rm` by explicit id still
works on one when you know whose it is; they expire in 24 h like everything else.

## Sending a file to Safzan on Telegram

docshare is the **fallback** for that, not the default. Telegram's bot upload
limit is 50 MB:

- **Under 50 MB**: send the file itself with `tg file <path> -d -c "<caption>"`.
  It arrives as a document he can open directly.
- **Over 50 MB**: upload here, then send the URL with `tg send`. Say why it is
  a link and that it expires in 24 h.

## When not to use

- The user wants a long-lived URL. Uploads are deleted after 24 h.
- The file contains secrets you wouldn't put on a third-party host.
- The file is over 400 MB (or over 5 GB even with `DOCSHARE_ADMIN_KEY` / `~/.config/docshare/admin-key`).
- The user already has their own hosting and didn't ask for docshare.

## Other deployments and the admin key

- `DOCSHARE_ENDPOINT=https://your.example docshare file` targets another
  docshare deployment. It never gets the token and admin key saved for
  docs.safzan.dev, but a token of its own (`owner-token.<host>`), and an admin
  key only when you give one with the command.
- `DOCSHARE_ADMIN_KEY` (instance owner only; for docs.safzan.dev auto-loaded from
  `~/.config/docshare/admin-key` if present) raises the per-file cap to
  5 GB (R2 single-PUT ceiling) and skips the daily cap. The script sends it in
  a header file, never in argv. Global storage cap (9 GB) and 24 h TTL still
  apply. Pass `--force` only against instances whose `MAX_ADMIN_DOC_BYTES` is
  configured lower than 5 GB. Ten wrong admin keys from one address lock that
  address for 10 minutes (429 `admin_locked`); the right key still works from
  another address.

## Raw API (no script)

The full API reference is at <https://docs.safzan.dev/llms.txt>. The shortest
forms:

```bash
T=$(cat ~/.config/docshare/owner-token)
curl -sT file.txt -H "x-owner-token: $T" -H 'accept: application/json' \
  https://docs.safzan.dev/upload/file.txt           # ≤100 MB; JSON with id/url/rawUrl
curl -s -X DELETE -H "x-owner-token: $T" <share URL>  # delete
curl -s -H "x-owner-token: $T" https://docs.safzan.dev/api/mine   # list
```

Files over 100 MB go up in parts (`/api/doc/multipart` → `PUT
/api/doc/part/<id>/<n>` → `/api/doc/finalize`). The script always uses that
flow, and the older presigned one with servers that lack it. Errors are JSON `{"error": "<code>", "hint": "..."}`.
