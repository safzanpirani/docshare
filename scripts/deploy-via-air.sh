#!/bin/bash
# Deploys from max: bundles here and uploads from the MacBook Air (`mac`), where wrangler is signed in.
# Commit and push first, so that the default branch is what runs.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"; cd "$root"
[ -z "$(git status --porcelain)" ] || { echo "uncommitted changes: commit them first" >&2; exit 1; }
out="$(mktemp -d /tmp/docshare-deploy.XXXXXX)"; far="/tmp/$(basename "$out")"
trap 'rm -rf "$out"; ssh mac "rm -rf $far"' EXIT
npx wrangler deploy --dry-run --outdir "$out" >/dev/null 2>&1
rm -f "$out"/*.map "$out"/README.md
rsync -a dist "$out/"
# The bundle is finished: no build step there, and the page, icons and texts lie beside it.
awk '/^\[build\]/{skip=1;next} skip&&/^$/{skip=0} !skip' wrangler.toml |
  sed 's#^main = .*#main = "index.js"\nno_bundle = true\nfind_additional_modules = true\nbase_dir = "."#' > "$out/wrangler.toml"
rsync -a "$out/" "mac:$far/"
ssh mac "zsh -lc 'cd $far && npx --yes wrangler deploy ${1:-} 2>&1 | tail -3'"
