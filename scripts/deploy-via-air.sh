#!/bin/bash
# Deploys from max: bundles here and uploads from the MacBook Air (`mac`), where wrangler is signed in.
# Commit and push first, so that the default branch is what runs.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"; cd "$root"
status="$(git status --porcelain)"
[ -z "$status" ] || { echo "uncommitted changes: commit them first" >&2; exit 1; }
tmp="$(mktemp -d /tmp/docshare-deploy.XXXXXX)"
far=''
cleanup() {
  cd "$root"
  rm -rf "$tmp"
  if [[ $far =~ ^/tmp/docshare-deploy\.[a-zA-Z0-9]+$ ]]; then ssh mac "rm -rf $far"; fi
}
trap cleanup EXIT
# Build from the commit in a fresh directory. A concurrent dev build can rewrite
# both dist/ and src/generated.ts in the working tree.
out="$tmp/bundle"
mkdir "$tmp/src" "$out"
git archive HEAD | tar -x -C "$tmp/src"
ln -s "$root/node_modules" "$tmp/src/node_modules"
cd "$tmp/src"
node_modules/.bin/wrangler deploy --dry-run --outdir "$out"
test -s "$out/index.js"
test -s dist/_a/app-*.js && test -s dist/_a/view-*.js || exit 1
rm -f "$out"/*.map "$out"/README.md
mv dist "$out/"
# The bundle is finished: no build step there, and the page, icons and texts lie beside it.
awk '/^\[build\]/{skip=1;next} skip&&/^$/{skip=0} skip{next}
     /^main = /{print "main = \"index.js\"\nno_bundle = true\nfind_additional_modules = true\nbase_dir = \".\"";next}
     {print}' wrangler.toml > "$out/wrangler.toml"
far="$(ssh mac 'mktemp -d /tmp/docshare-deploy.XXXXXX')"
[[ $far =~ ^/tmp/docshare-deploy\.[a-zA-Z0-9]+$ ]]
rsync -a "$out/" "mac:$far/"
{
  printf 'cd %q && npx --yes wrangler deploy' "$far"
  if (( $# )); then printf ' %q' "$@"; fi
  printf '\n'
} | ssh mac 'zsh -l -s' 2>&1 | tail -3
