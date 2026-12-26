#!/bin/bash
# Puts the committed default branch on Cloudflare. Arguments go to `wrangler deploy`, for example --dry-run.
# The token lies in ~/.config/docshare/cloudflare.env (CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID, mode 600).
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"; cd "$root"
[ -z "$(git status --porcelain)" ] || { echo "uncommitted changes: commit them first" >&2; exit 1; }
git fetch -q origin master
git merge-base --is-ancestor origin/master HEAD || { echo "this checkout lacks commits of origin/master, which may be live: merge them first" >&2; exit 1; }
set -a; . "${DOCSHARE_CLOUDFLARE_ENV:-$HOME/.config/docshare/cloudflare.env}"; set +a
tmp="$(mktemp -d /tmp/docshare-deploy.XXXXXX)"
trap 'rm -rf "$tmp"' EXIT
# Build from the commit in a fresh directory. A concurrent dev build can rewrite
# both dist/ and src/generated.ts in the working tree.
git archive HEAD | tar -x -C "$tmp"
ln -s "$root/node_modules" "$tmp/node_modules"
cd "$tmp"
node_modules/.bin/wrangler deploy "$@"
