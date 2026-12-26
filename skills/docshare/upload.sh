#!/usr/bin/env bash
# docshare — upload files to a docshare instance and manage your uploads.
#
#   upload.sh [options] <file|dir|->... upload; prints one URL and one
#                                       docshare://<id> address per file
#                                       (a directory uploads as <dir>.zip)
#   upload.sh open <address|url|id>     show an upload's URL and metadata
#   upload.sh ls [--json]               list your uploads (newest first)
#   upload.sh rm <address|url|id>... | --all
#                                       delete uploads
#   upload.sh usage [--json]            daily quota and service storage
#   upload.sh make-room [bytes] [--dry-run]
#                                       delete your oldest uploads until
#                                       <bytes> more fits
#
# Stdout carries only results (URLs or JSON); progress and errors go to stderr.
# Pure bash + curl, no python, no jq. Run with --help for every option.

set -euo pipefail

ENDPOINT="${DOCSHARE_ENDPOINT:-https://docs.safzan.dev}"
while [ "$ENDPOINT" != "${ENDPOINT%/}" ]; do ENDPOINT=${ENDPOINT%/}; done
# One spelling for each server, or the same one would count as another below:
# capitals in the scheme and host mean nothing, and neither does https' own port.
host=${ENDPOINT#*://}; path=${host#"${host%%/*}"}; host=${host%%/*}
user=${host%"${host##*@}"}
host=$(printf '%s' "${host##*@}" | tr '[:upper:]' '[:lower:]')
case "$ENDPOINT" in *://*)
  scheme=$(printf '%s' "${ENDPOINT%%://*}" | tr '[:upper:]' '[:lower:]')
  [ "$scheme" != https ] || host=${host%:443}
  ENDPOINT="$scheme://$user$host$path" ;;
esac
CONFIG_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/docshare"
TOKEN_FILE="$CONFIG_DIR/owner-token"
ADMIN_KEY_FILE="${DOCSHARE_ADMIN_KEY_FILE:-}"
if [ "$ENDPOINT" = https://docs.safzan.dev ]; then
  ADMIN_KEY_FILE="${ADMIN_KEY_FILE:-$CONFIG_DIR/admin-key}"
else
  # The saved files belong to docs.safzan.dev: whoever runs another server could
  # use what it is sent there. So that one gets a token of its own, by host.
  TOKEN_FILE="$TOKEN_FILE.$(printf '%s' "$host" | LC_ALL=C tr -c 'a-z0-9.-' _)"
fi
TOKEN_FILE="${DOCSHARE_TOKEN_FILE:-$TOKEN_FILE}"

# Exit codes callers can branch on.
EX_SERVER=2   # network failure or unexpected server response
EX_LIMIT=3    # a cap or rate limit refused the request
EX_USAGE=64
EX_NOINPUT=66
EX_UNAVAILABLE=69

usage() {
  cat <<'EOF'
usage: docshare [options] <file|dir|->...    upload files, print one URL and
                                             docshare://<id> address each;
                                             a directory uploads as <dir>.zip
       docshare open <address|url|id> [--json] [--browser]
                                             show an upload's URL, name, size
                                             and expiry (read only); --browser
                                             also opens it
       docshare ls [--json]                  list your uploads
       docshare rm <address|url|id>... | rm --all
                                             delete uploads; a --together link
                                             goes with its files, except those
                                             that another such link shows; an
                                             expired one goes alone
       docshare usage [--json]               daily quota + service storage
       docshare make-room [bytes] [--dry-run]
                                             delete your oldest uploads until
                                             <bytes> more fits; without a size
                                             only the number of uploads counts

upload options:
  --force        admin-only size override (up to 5 GB; storage cap still applies)
  --raw          print the ?raw=1 URL (give this to another agent to read)
  --json         print one JSON object per file: id, address, url, rawUrl,
                 filename, size, expiresAt
  --make-room    if a daily/storage cap blocks the upload, delete your oldest
                 uploads to fit it (reported on stderr)
  --follow-links a folder with links that lead out of it: send the files they
                 lead to as well (without this, such a folder is refused)
  --together     several files: print one link that shows them all
  -n, --name N   filename for stdin (-) uploads (default: stdin.txt)
  -q, --quiet    no progress output

environment:
  DOCSHARE_ENDPOINT     server (default https://docs.safzan.dev)
  DOCSHARE_OWNER_TOKEN  owner token; default is read from, or created in,
                        ~/.config/docshare/owner-token (for another server:
                        owner-token.<host>)
  DOCSHARE_ADMIN_KEY    admin key for the instance owner (up to 5 GB, no
                        daily cap); for docs.safzan.dev the default is read
                        from ~/.config/docshare/admin-key if present

An upload that breaks off continues when you run the same command again, as
long as the file, the folder or the piped input is still the same.

addresses:
  docshare://<id> names one upload (<id> is 8-32 letters and digits). An
  upload prints it beside the URL (on stderr when stdout is not a terminal,
  so `url=$(docshare f)` still gets just the URL); open, rm, and a bare
  `docshare <address>` take it wherever they take an id or URL. Opening an
  address never writes.

exit codes: 0 ok, 2 server/network error, 3 refused by a cap or rate limit,
64 bad usage or malformed address, 65 empty file or folder, or a link that
leads out of the folder, 66 missing file or no such upload
EOF
}

die() { echo "docshare: $1" >&2; exit "${2:-1}"; }
say() { [ "$QUIET" = 1 ] || echo "$1" >&2; }

command -v curl >/dev/null || die "curl is required but not found on PATH" "$EX_UNAVAILABLE"

# ---------------------------------------------------------------- JSON helpers

# Escape a string for a JSON string literal.
json_str() {
  local s=$1
  s=${s//\\/\\\\}
  s=${s//\"/\\\"}
  s=${s//$'\t'/\\t}
  s=${s//$'\n'/\\n}
  s=${s//$'\r'/\\r}
  printf '"%s"' "$(printf '%s' "$s" | tr -d '\000-\010\013\014\016-\037')"
}

# Pull one field out of a flat JSON object. The server's responses are flat
# per item, so a regex that honours escaped quotes is enough.
json_field() { # json_field <json> <key>
  local json=$1 key=$2 m
  m=$(printf '%s' "$json" | grep -oE "\"$key\":(\"([^\"\\\\]|\\\\.)*\"|-?[0-9.]+|true|false|null)" | head -n1) || true
  m=${m#\"$key\":}
  case "$m" in
    \"*) m=${m#\"}; m=${m%\"}; m=${m//\\\"/\"}; m=${m//\\\//\/}; m=${m//\\\\/\\} ;;
  esac
  printf '%s' "$m"
}

# Split {"items":[{...},{...}]} into one object per line.
json_items() {
  printf '%s' "$1" | sed -e 's/^.*"items":\[//' -e 's/\][^]]*$//' | sed 's/},{/}\
{/g' | grep '^{' || true
}

human_size() {
  local b=${1:-0}
  if [ "$b" -ge 1073741824 ]; then awk "BEGIN{printf \"%.1f GB\", $b/1073741824}"
  elif [ "$b" -ge 1048576 ]; then awk "BEGIN{printf \"%.1f MB\", $b/1048576}"
  elif [ "$b" -ge 1024 ]; then awk "BEGIN{printf \"%.0f KB\", $b/1024}"
  else printf '%s B' "$b"; fi
}

# Minutes or hours until an epoch-ms timestamp.
time_left() {
  local ms=${1:-0} now left
  now=$(date +%s)
  left=$(( ms / 1000 - now ))
  if [ "$left" -le 0 ]; then printf 'expired'
  elif [ "$left" -ge 3600 ]; then printf '%dh left' $(( left / 3600 ))
  else printf '%dm left' $(( left / 60 )); fi
}

# The address of an upload: docshare://<id>. Ids are letters and digits only,
# so the id needs no percent-encoding.
address_of() { printf 'docshare://%s' "$1"; }

# Percent-encode a filename the way the server builds share URLs
# (encodeURIComponent), byte by byte.
uri_encode() {
  local LC_ALL=C s=$1 out="" c i
  for (( i = 0; i < ${#s}; i++ )); do
    c=${s:i:1}
    case "$c" in
      [A-Za-z0-9._~!*\'\(\)-]) out+=$c ;;
      *) out+=$(printf '%%%02X' $(( $(printf '%d' "'$c") & 255 ))) ;;
    esac
  done
  printf '%s' "$out"
}

# ---------------------------------------------------------------- identity

# The owner token proves which uploads are yours (for ls/rm/make-room). The
# server stores only its hash. It is a credential, so it never goes in argv:
# headers reach curl through a private config file.
owner_token() {
  if [ -n "${DOCSHARE_OWNER_TOKEN:-}" ]; then printf '%s' "$DOCSHARE_OWNER_TOKEN"; return; fi
  if [ ! -s "$TOKEN_FILE" ]; then
    mkdir -p "$(dirname "$TOKEN_FILE")"
    ( umask 077
      LC_ALL=C tr -dc 'A-Za-z0-9_-' </dev/urandom | head -c 32 >"$TOKEN_FILE" )
  fi
  tr -d '[:space:]' <"$TOKEN_FILE"
}

HDRCFG=""
TMPIN=""
TMPZIP=""
TMPPOSTER=""
LANE_PIDS=""
JOB_LOCK=""
GUARD=""
LINKS=() # with --together: finished files, until one link shows them all
cleanup() {
  [ -z "$LANE_PIDS" ] || kill $LANE_PIDS 2>/dev/null || true
  [ -z "$JOB_LOCK" ] || unlock_job
  [ -z "$GUARD" ] || leave_guard
  rm -f "$HDRCFG" "$TMPIN"
  [ -z "$TMPZIP" ] || rm -rf "$TMPZIP"
  [ -z "$TMPPOSTER" ] || rm -rf "$TMPPOSTER"
  if [ ${#LINKS[@]} -gt 0 ]; then
    echo "docshare: there is no link for all files yet; run the same command again to get it. Already online:" >&2
    printf '  %s\n' "${LINKS[@]}" >&2
  fi
}
trap cleanup EXIT
# Without these, bash may leave the upload lanes running after it stops.
trap 'exit 130' INT
trap 'exit 143' TERM

admin_key() {
  if [ -n "${DOCSHARE_ADMIN_KEY:-}" ]; then printf '%s' "$DOCSHARE_ADMIN_KEY"; return; fi
  if [ -s "$ADMIN_KEY_FILE" ]; then tr -d '[:space:]' <"$ADMIN_KEY_FILE"; fi
}

header_config() {
  [ -n "$HDRCFG" ] && return
  HDRCFG=$(mktemp "${TMPDIR:-/tmp}/docshare.XXXXXX")
  chmod 600 "$HDRCFG"
  printf 'header = "x-owner-token: %s"\n' "$(owner_token)" >>"$HDRCFG"
  local akey
  akey=$(admin_key)
  if [ -n "$akey" ]; then
    printf 'header = "x-admin-key: %s"\n' "$akey" >>"$HDRCFG"
  fi
}

# ---------------------------------------------------------------- HTTP

# api <METHOD> <path> [json-body] — sets STATUS and BODY; never exits.
STATUS=0
BODY=""
api() {
  header_config
  local out args=(--silent --show-error --connect-timeout 20 --max-time 120 -K "$HDRCFG" -X "$1"
    -H 'accept: application/json' -w '\n%{http_code}')
  [ $# -ge 3 ] && args+=(-H 'content-type: application/json' --data "$3")
  if ! out=$(curl "${args[@]}" "$ENDPOINT$2" 2>&1); then
    STATUS=0; BODY=$out; return 0
  fi
  STATUS=${out##*$'\n'}
  BODY=${out%$'\n'*}
}

# Explain a failed response and exit with the matching code.
fail_response() { # fail_response <what>
  local what=$1 err hint extra=""
  [ "$STATUS" != 0 ] || die "$what: cannot reach $ENDPOINT: $BODY" "$EX_SERVER"
  err=$(json_field "$BODY" error)
  [ -n "$err" ] || die "$what: HTTP $STATUS: $(printf '%s' "$BODY" | head -c 300)" "$EX_SERVER"
  case "$err" in
    daily_count)
      extra=" (used $(json_field "$BODY" used) of $(json_field "$BODY" limit) uploads today; resets $(json_field "$BODY" resetsAt))"
      hint="rerun with --make-room to delete your oldest uploads, or free space with 'docshare ls' + 'docshare rm'" ;;
    daily_bytes)
      extra=" ($(human_size "$(json_field "$BODY" used)") of $(human_size "$(json_field "$BODY" limit)") used today; resets $(json_field "$BODY" resetsAt))"
      hint="rerun with --make-room to delete your oldest uploads, or free space with 'docshare ls' + 'docshare rm'" ;;
    storage_full)
      hint="rerun with --make-room to delete your oldest uploads, or retry later" ;;
    cannot_make_room)
      hint=$(json_field "$BODY" hint) ;;
    too_large)
      extra=" (max $(human_size "$(json_field "$BODY" max)"))"
      hint=$(json_field "$BODY" hint) ;;
    *) hint=$(json_field "$BODY" hint) ;;
  esac
  # Asking once more would delete what this command has just uploaded.
  case "$MAKE_ROOM $err" in
    "refused daily_count"|"refused daily_bytes"|"refused storage_full")
      hint="to make room, this server could also delete files that this command has just uploaded, so it was not asked to; free space with 'docshare ls' + 'docshare rm'" ;;
    "1 daily_count"|"1 daily_bytes"|"1 storage_full"|"safe daily_count"|"safe daily_bytes"|"safe storage_full")
      hint="deleting your older uploads would not make enough room; try again later, or free space with 'docshare ls' + 'docshare rm'" ;;
  esac
  echo "docshare: $what: $err$extra" >&2
  [ -z "$hint" ] || echo "docshare: hint: $hint" >&2
  case "$STATUS" in 409|429|507) exit "$EX_LIMIT" ;; *) exit "$EX_SERVER" ;; esac
}

ok() { [ "$STATUS" -ge 200 ] 2>/dev/null && [ "$STATUS" -lt 300 ]; }

# Report items a make-room pass deleted, from an `evicted`/`deleted` array.
report_deleted() { # report_deleted <json> <key> <verb>
  local list names
  # A file name may hold a ']' too, so names are matched as a whole.
  list=$(printf '%s' "$1" | grep -oE "\"$2\":\[(\"([^\"\\\\]|\\\\.)*\"|[^]\"])*\]" | head -n1) || true
  [ -n "$list" ] || return 0
  names=$(printf '%s' "$list" | grep -oE '"filename":"([^"\\]|\\.)*"' | sed -e 's/^"filename":"//' -e 's/"$//' | paste -sd, - | sed 's/,/, /g') || true # an empty list
  [ -z "$names" ] || echo "docshare: $3: $names" >&2
}

# ---------------------------------------------------------------- upload

mime_for() { # mime_for <path> <name>
  local mime
  mime=$(file --mime-type -b "$1" 2>/dev/null || true)
  [ -n "$mime" ] || mime="application/octet-stream"
  # `file` labels Android packages as zip, and Android then refuses to install
  # from the share URL. Declare the real type for extensions that matter.
  case "$2" in
    *.apk) mime="application/vnd.android.package-archive" ;;
    *.ipa) mime="application/octet-stream" ;;
    *.md) mime="text/markdown" ;;
  esac
  printf '%s' "$mime"
}

# ---------------------------------------------------------------- parts
#
# A file goes up in parts through the server, a few at a time. A dropped
# connection repeats one part. What was sent is remembered under $UNFINISHED,
# so running the same command again continues where the last one stopped.

UNFINISHED="${XDG_STATE_HOME:-$HOME/.local/state}/docshare/unfinished"
LANES=4
PART_TRIES=6

# The server ties an upload to the token that began it.
whose() { printf '%s|%s' "$ENDPOINT" "$(owner_token)"; }

# The same file (or folder, or piped input), unchanged, on the same server, for
# the same owner.
job_dir() { # job_dir <path> <name> <size>
  # The zip of a folder and the copy of piped input are new files every time.
  if [ "$1" = "$TMPIN" ] || { [ -n "$TMPZIP" ] && [ "${1#"$TMPZIP"/}" != "$1" ]; }; then
    printf '%s/%s%s' "$UNFINISHED" "$TOGETHER_JOBS" "$(printf '%s|%s|%s' "$(whose)" "$2" "$(cksum <"$1")" | cksum | tr ' ' -)"
    return
  fi
  printf '%s/%s%s' "$UNFINISHED" "$TOGETHER_JOBS" "$(printf '%s|%s' "$(whose)" "$(file_key "$@")" | cksum | tr ' ' -)"
}
file_key() { # file_key <path> <name> <size>
  local stamp
  # Seconds alone miss a same-size rewrite. Follow symlinks and include file
  # identity. For a rewrite that kept the modification time see same_parts.
  stamp=$(stat -Lc '%d:%i:%s:%y' -- "$1" 2>/dev/null || stat -Lf '%d:%i:%z:%Fm' "$1") || return 1
  printf '%s|%s|%s|%s' "$(cd "$(dirname "$1")" && pwd -P)/$(basename "$1")" "$2" "$3" "$stamp"
}

# Moves with every rewrite, but also with a tag or a permission, and by itself
# some seconds after a Mac screenshot. So a new time only means: compare.
change_time() { stat -Lc %z -- "$1" 2>/dev/null || stat -Lf %Fc "$1"; }

# When a process started, and since which start of which machine that counts:
# process ids are used again, in a container by the very same command. Nothing
# when the process is gone (or on a system that cannot tell).
start_of() { # start_of <pid>
  local state start boot
  if state=$(cat "/proc/$1/stat" 2>/dev/null); then
    # ps works the time out anew on Linux, and may be a second off.
    set -- ${state##*) }
    state=$1 start=${20}
    boot=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null) || true
  else
    state=$(LC_ALL=C TZ=UTC0 ps -o stat= -o lstart= -p "$1" 2>/dev/null) || return 0
    set -- $state
    state=$1; shift
    start=$*
    boot=$(/usr/sbin/sysctl -n kern.bootsessionuuid 2>/dev/null) || true
  fi
  # Z: it was killed, and its parent has not taken notice yet.
  case "$state" in Z*) printf gone ;; *) printf '%s %s' "$boot" "$start" ;; esac
}

# One command at a time sends a file: a second one would mix up the parts. With
# --together it is one at a time for the whole group, until its link is made:
# the finished files wait there, and would end up behind two links.
lock_of() { # lock_of <job or lock>
  local job=${1%.lock}
  case "${job##*/}" in t*-*-*) job=${job%-*-*} ;; esac # t<group>-<file>, each two numbers
  printf '%s.lock' "$job"
}

# Judging a lock and replacing it must be one step, or two commands both take
# over from a dead one. So both happen only while holding this directory.
enter_guard() {
  local guard="$UNFINISHED.guard" now seen="" same=0
  mkdir -p "$UNFINISHED" || return 1
  until mkdir "$guard" 2>/dev/null; do
    now=$(change_time "$guard" 2>/dev/null) || now=""
    [ "$now" = "$seen" ] || { seen=$now; same=0; }
    same=$(( same + 1 ))
    if [ "$same" = 100 ]; then
      # Not there, and yet it cannot be made: no space, or not allowed.
      [ -n "$now" ] || return 1
      # It is held for a moment only, so its command was killed in that moment.
      # Of all who wait, one removes it: the next may be holding a new one.
      if mkdir "$guard.old" 2>/dev/null; then
        [ "$(change_time "$guard" 2>/dev/null)" != "$seen" ] || rmdir "$guard" 2>/dev/null || true
        rmdir "$guard.old"
      fi
    fi
    [ "$same" -lt 200 ] || return 1
    sleep 0.1
  done
  GUARD=$guard
}
leave_guard() { rmdir "$GUARD" 2>/dev/null || true; GUARD=""; }

job_owner() { # job_owner <job or lock> — prints the process that is sending it, if any
  local held pid since now
  held=$(cat "$(lock_of "$1")" 2>/dev/null) && [ -n "$held" ] || return 1
  pid=${held%% *}
  since=${held#* }
  now=$(start_of "$pid")
  # Without both starts, a living id has to do.
  if [ -n "$now" ] && [ -n "$since" ]; then [ "$now" = "$since" ] || return 1
  else kill -0 "$pid" 2>/dev/null || return 1; fi
  printf '%s' "$pid"
}

# Unfinished uploads end with their 24 hours; so does the memory of them. One
# that is still being sent stays: a laptop may have slept in the middle of it.
forget_old_jobs() {
  local old
  find "$UNFINISHED" -mindepth 1 -maxdepth 1 -mmin +1200 2>/dev/null | while IFS= read -r old; do
    job_owner "$old" >/dev/null || rm -rf "$old"
  done || true
}

lock_job() { # lock_job <name> — locks $job for this process, or stops
  local owner
  [ -z "$JOB_LOCK" ] || return 0 # its group is locked already
  enter_guard || die "$1: cannot write to $UNFINISHED" "$EX_SERVER"
  if owner=$(job_owner "$job"); then
    [ "$TOGETHER" = 0 ] || die "another docshare command is already sending these files (process $owner). When it is done, 'docshare ls' shows its link, or run this command again." "$EX_SERVER"
    die "$1: another docshare command is already sending this file (process $owner). When it is done, 'docshare ls' shows the link." "$EX_SERVER"
  fi
  forget_old_jobs
  JOB_LOCK=$(lock_of "$job")
  ( umask 077; printf '%s %s\n' "$$" "$(start_of $$)" >"$JOB_LOCK" ) 2>/dev/null || die "$1: cannot write to $UNFINISHED" "$EX_SERVER"
  leave_guard
}

# Needs no guard: no command replaces the lock of a living process.
unlock_job() {
  case "$(cat "$JOB_LOCK" 2>/dev/null)" in "$$ "*) rm -f "$JOB_LOCK" ;; esac
  JOB_LOCK=""
}
file_done() { [ "$TOGETHER" = 1 ] || unlock_job; }

cannot_save() { # cannot_save <name>
  die "$1: cannot save the progress in $UNFINISHED. Is the disk full? Free some space, then run the same command again to continue" "$EX_SERVER"
}

# These use the variables of upload_one.
part_bytes() { # part_bytes <n>
  dd if="$path" bs=1048576 skip=$(( ($1 - 1) * partsize / 1048576 )) count=$(( partsize / 1048576 )) 2>/dev/null
}
part_sum() { part_bytes "$1" | cksum | tr ' ' -; }

# Whether the file still has the bytes of every part that was sent. A receipt
# holds the server's etag and, on its second line, the checksum of the part.
same_parts() {
  local n
  for (( n = 1; n <= parts; n++ )); do
    [ ! -s "$sent/$n" ] || [ "$(sed -n 2p "$sent/$n")" = "$(part_sum "$n")" ] || return 1
  done
}

send_part() { # send_part <n>
  local n=$1 try out code sum
  sum=$(part_sum "$n")
  for (( try = 1; try <= PART_TRIES; try++ )); do
    out=$(part_bytes "$n" \
      | curl --silent --connect-timeout 20 --speed-limit 1024 --speed-time 60 --max-time 1800 -X PUT \
        -H "@$job/upload-header" -H 'content-type: application/octet-stream' -H 'expect:' \
        --data-binary @- -w '\n%{http_code}' "$ENDPOINT/api/doc/part/$id/$n") || out=$'\n0'
    code=${out##*$'\n'}
    if [ "$code" = 200 ]; then
      out=$(json_field "$out" etag)
      if [ -n "$out" ]; then
        printf '%s\n%s\n' "$out" "$sum" >"$sent/$n.$$.tmp" && mv "$sent/$n.$$.tmp" "$sent/$n" && return 0
        return 1
      fi
    fi
    # The server does not know this upload, or refuses the part: no retry helps.
    case "$code" in 400|404|410) echo "$code" >"$sent/failed"; return 1 ;; esac
    [ ! -e "$sent/failed" ] && kill -0 $$ 2>/dev/null || return 1
    [ "$try" = "$PART_TRIES" ] || sleep $(( try < 5 ? 1 << (try - 1) : 15 ))
  done
  echo network >"$sent/failed"
  return 1
}

send_parts() { # sends every part that is not in $sent yet
  local lane n pid done_parts last=-1
  mkdir -p "$sent" || return 1
  rm -f "$sent/failed"
  for (( lane = 1; lane <= LANES && lane <= parts; lane++ )); do
    ( trap - EXIT
      for (( n = lane; n <= parts; n += LANES )); do
        kill -0 $$ 2>/dev/null || exit 1 # the command itself was stopped
        [ -s "$sent/$n" ] || { [ ! -e "$sent/failed" ] && send_part "$n"; } || exit 1
      done ) &
    LANE_PIDS="$LANE_PIDS $!"
  done
  if [ "$QUIET" = 0 ] && [ -t 2 ] && [ "$parts" -gt 1 ]; then
    while kill -0 $LANE_PIDS 2>/dev/null; do
      done_parts=$(find "$sent" -type f -name '[0-9]*' ! -name '*.tmp' | wc -l | tr -d ' ')
      [ "$done_parts" = "$last" ] || printf '\rUploading %s: %d%%' "$name" $(( done_parts * 100 / parts )) >&2
      last=$done_parts
      sleep 1
    done
    printf '\r\033[K' >&2
  fi
  for pid in $LANE_PIDS; do wait "$pid" || true; done
  LANE_PIDS=""
  [ ! -e "$sent/failed" ] || return 1
  # A full disk loses the receipt of a part, and the word of the failure too.
  for (( n = 1; n <= parts; n++ )); do [ -s "$sent/$n" ] || return 1; done
}

# A still and the picture size, when ffmpeg is around: the page then opens with
# a picture and the right shape, and chat apps show a card.
MEDIA=""
media_facts() { # media_facts <path> <mime>
  MEDIA=""
  local facts w h d turn
  case "$2" in video/*|image/*) ;; *) return 0 ;; esac
  command -v ffprobe >/dev/null || return 0
  facts=$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height:stream_side_data=rotation:format=duration -of default=nw=1 "$1" 2>/dev/null </dev/null) || return 0
  w=$(printf '%s\n' "$facts" | sed -n 's/^width=\([0-9]*\)$/\1/p' | head -n1)
  h=$(printf '%s\n' "$facts" | sed -n 's/^height=\([0-9]*\)$/\1/p' | head -n1)
  d=$(printf '%s\n' "$facts" | sed -n 's/^duration=\([0-9.]*\)$/\1/p' | head -n1)
  turn=$(printf '%s\n' "$facts" | sed -n 's/^rotation=-*\([0-9]*\).*$/\1/p' | head -n1)
  [ -n "$w" ] && [ -n "$h" ] || return 0
  case "$turn" in 90|270) local t=$w; w=$h; h=$t ;; esac
  case "$2" in image/*) MEDIA=",\"media\":{\"width\":$w,\"height\":$h}"; return 0 ;; esac
  MEDIA=",\"media\":{\"width\":$w,\"height\":$h,\"duration\":${d:-0}}"
  command -v ffmpeg >/dev/null || return 0
  [ -n "$TMPPOSTER" ] || TMPPOSTER=$(mktemp -d "${TMPDIR:-/tmp}/docshare-poster.XXXXXX")
  rm -f "$TMPPOSTER/p.jpg"
  local at
  # macOS's awk needs the parentheses: without them it refuses the program.
  at=$(awk "BEGIN{d=${d:-0}/3; print (d<1?d:1)}")
  ffmpeg -v error -ss "$at" -i "$1" -frames:v 1 -vf "scale='min(1280,iw)':-2" -q:v 5 -y "$TMPPOSTER/p.jpg" </dev/null 2>/dev/null || rm -f "$TMPPOSTER/p.jpg"
  if [ -s "$TMPPOSTER/p.jpg" ]; then
    curl --silent --max-time 30 -X PUT -H "@$job/upload-header" -H 'content-type: image/jpeg' --data-binary "@$TMPPOSTER/p.jpg" \
      --output /dev/null "$ENDPOINT/api/doc/poster/$id" || true
  fi
}

# What a person sees at the link, for the line after it.
viewer_for() { # viewer_for <name> <mime>
  local ext
  ext=$(printf '%s' "${1##*.}" | tr '[:upper:]' '[:lower:]')
  case "$ext" in
    md|markdown) echo 'a formatted page' ;; csv|tsv) echo 'a table' ;; json) echo 'a tree they can fold' ;; diff|patch) echo 'the changes, file by file' ;;
    html|htm) echo 'the page, safely boxed' ;; pdf) echo 'the pages' ;; zip|jar|apk|ipa) echo 'the list of files inside' ;; glb) echo 'the model in 3D' ;;
    log) echo 'the log with colours and search' ;;
    *) case "$2" in video/*) echo 'a video player' ;; audio/*) echo 'an audio player' ;; image/*) echo 'the picture' ;; text/*|application/json|application/xml) echo 'the text' ;; *) echo 'a download button' ;; esac ;;
  esac
}

UPLOADED=()
JOB_DIRS=() # of the same uploads
uploaded_ids() { # uploaded_ids [more]... — as a JSON list
  local ids=""
  [ $(( ${#UPLOADED[@]} + $# )) = 0 ] || ids=$(printf '"%s",' ${UPLOADED[@]+"${UPLOADED[@]}"} "$@")
  printf '[%s]' "${ids%,}"
}
earlier_ids() { # what earlier runs of the same --together have sent or begun
  local begun
  [ "$TOGETHER" = 1 ] || return 0
  for begun in "$UNFINISHED/$TOGETHER_JOBS"*/begin; do
    [ ! -s "$begun" ] || printf '%s ' "$(json_field "$(cat "$begun")" id)"
  done
}
# The version of 25 December named its uploads without the owner and noted no
# checksums. The time of the last change was in the name, so the file is the
# same; whether the upload is finished, and ours, only the server knows.
adopt_old_job() { # uses the variables of upload_one
  local old mine
  old="$UNFINISHED/$(printf '%s|%s:%s' "$ENDPOINT" "$(file_key "$path" "$name" "$size")" "$changed" | cksum | tr ' ' -)"
  [ -s "$old/begin" ] && [ ! -e "$job" ] || return 0
  api GET /api/mine
  ok || fail_response "$name" # not knowing is not a no: it would go up a second time
  mine=$(json_items "$BODY" | grep -F "\"id\":\"$(json_field "$(cat "$old/begin")" id)\"") || return 0
  [ "$(json_field "$mine" matchedBy)" = token ] || return 0
  printf '%s' "$changed" >"$old/changed" && mv "$old" "$job" || cannot_save "$name"
}
upload_one() { # upload_one <path> <name>
  local path=$1 name=$2 size mime body keep id puturl dlurl progress attempt waited=0
  local route=/api/doc/multipart uploadid="" partsize=0 parts=0 job="" sent="" resumed=0 changed
  size=$(wc -c <"$path" | tr -d ' ')
  [ "$size" -gt 0 ] || die "$name: file is empty" 65
  mime=$(mime_for "$path" "$name")

  # 1) presign — reserves an id, charges the daily quota, returns a PUT URL.
  body="{\"filename\":$(json_str "$name"),\"size\":$size,\"contentType\":$(json_str "$mime")"
  [ "${FORCE:-0}" = 1 ] && body="$body,\"force\":true"
  job=$(job_dir "$path" "$name" "$size")
  changed=$(change_time "$path")
  lock_job "$name"
  adopt_old_job
  if [ -s "$job/begin" ]; then
    STATUS=200; BODY=$(cat "$job/begin"); resumed=1
    case " ${UPLOADED[*]-} " in
      # The same file twice in one command: one link needs two uploads.
      *" $(json_field "$BODY" id) "*) rm -rf "$job"; resumed=0 ;;
      *) say "Continuing $name ($(human_size "$size"))" ;;
    esac
  fi
  if [ "$resumed" = 0 ] && [ "$MAKE_ROOM" != 0 ]; then
    keep=$(uploaded_ids $(earlier_ids))
    # Servers from before "keep" ignore it, and would delete these files first.
    if [ "$MAKE_ROOM" = 1 ] && [ "$keep" != '[]' ]; then
      api GET /api/usage
      ok || fail_response "$name"
      if [ "$(json_field "$BODY" makeRoomKeeps)" = true ]; then MAKE_ROOM=safe; else MAKE_ROOM=refused; fi
    fi
    [ "$MAKE_ROOM" = refused ] || body="$body,\"makeRoom\":true,\"keep\":$keep"
  fi
  body="$body}"
  while [ "$resumed" = 0 ]; do
    [ "$route" = /api/doc/presign ] || say "Preparing $name ($(human_size "$size"))"
    api POST "$route" "$body"
    # Servers from before part uploads: one PUT straight to storage.
    if [ "$route" = /api/doc/multipart ] && [ -z "$(json_field "$BODY" uploadId)" ] && { [ "$STATUS" = 404 ] || [ "$STATUS" = 405 ]; }; then
      route=/api/doc/presign
      continue
    fi
    # The burst limit is two uploads a minute; wait it out rather than fail a
    # multi-file run halfway.
    if [ "$STATUS" = 429 ] && [ "$(json_field "$BODY" error)" = rate_limited ] && [ "$waited" -lt 3 ]; then
      local after
      after=$(json_field "$BODY" retryAfter)
      after=${after:-60}
      echo "docshare: rate limited; waiting ${after}s" >&2
      sleep "$after"
      waited=$((waited + 1))
      continue
    fi
    break
  done
  ok || fail_response "$name"
  report_deleted "$BODY" evicted "made room by deleting"
  id=$(json_field "$BODY" id)
  puturl=$(json_field "$BODY" putUrl)
  dlurl=$(json_field "$BODY" downloadUrl)
  uploadid=$(json_field "$BODY" uploadId)
  [ -n "$id" ] && [ -n "$puturl$uploadid" ] && [ -n "$dlurl" ] || die "$name: the server returned incomplete upload metadata" "$EX_SERVER"
  local final="{\"id\":\"$id\"}"

  if [ -n "$uploadid" ]; then
    partsize=$(json_field "$BODY" partSize)
    parts=$(json_field "$BODY" parts)
    # Named after the upload, so nothing left from an earlier one can mix in.
    sent="$job/$id"
    if [ "$resumed" = 1 ] && [ "$(cat "$job/changed" 2>/dev/null)" != "$changed" ] && ! same_parts; then
      rm -rf "$job"
      say "$name has changed; starting over"
      file_done
      upload_one "$path" "$name"
      return
    fi
    # "begin" is replaced in one step: a full disk must not empty the one of an earlier run.
    ( umask 077
      mkdir -p "$job" && printf 'x-upload-id: %s\n' "$uploadid" >"$job/upload-header" && printf '%s' "$changed" >"$job/changed" &&
        printf '%s' "$BODY" >"$job/begin.tmp" && mv "$job/begin.tmp" "$job/begin" ) || cannot_save "$name"
    say "Uploading $name"
    if ! send_parts; then
      local why n
      why=$(cat "$sent/failed" 2>/dev/null) || true
      [ -n "$why" ] || cannot_save "$name"
      if [ "$why" != network ]; then
        rm -rf "$job"
        # The server forgot an upload from an earlier run: begin again, once.
        if [ "$resumed" = 1 ]; then say "Starting over"; file_done; upload_one "$path" "$name"; return; fi
        die "$name: the server refused part of the file (HTTP $why); run the command again" "$EX_SERVER"
      fi
      die "$name: the connection failed; run the same command again to continue where it stopped" "$EX_SERVER"
    fi
    media_facts "$path" "$mime"
    if [ "$(job_dir "$path" "$name" "$size")" != "$job" ] || { [ "$(change_time "$path")" != "$changed" ] && ! same_parts; }; then
      rm -rf "$job"
      die "$name: file changed during upload; run the command again" "$EX_SERVER"
    fi
    final="{\"id\":\"$id\"$MEDIA,\"parts\":["
    for (( n = 1; n <= parts; n++ )); do
      [ "$n" = 1 ] || final="$final,"
      final="$final{\"partNumber\":$n,\"etag\":$(json_str "$(head -n1 "$sent/$n")")}"
    done
    final="$final]}"
  else

    # Older servers: PUT the bytes straight to R2. curl streams the file. A stalled transfer
    # fails within 60 s; every attempt has a 30 min ceiling.
    progress=(--silent)
    [ "$QUIET" = 1 ] || [ ! -t 2 ] || progress=(--progress-bar)
    for attempt in 1 2 3; do
      say "Uploading $name, attempt $attempt/3"
      # The signed URL is a temporary credential: feed it through stdin, not argv.
      if printf 'url = "%s"\n' "$puturl" | curl --config - --fail --show-error "${progress[@]}" \
        --connect-timeout 20 --max-time 1800 --speed-limit 1024 --speed-time 60 -X PUT \
        -H "content-type: $mime" --data-binary "@$path" --output /dev/null; then
        break
      fi
      [ "$attempt" -lt 3 ] || die "$name: upload failed after 3 attempts; not finalized" "$EX_SERVER"
      say "Upload interrupted; retrying in 2 seconds"
      sleep 2
    done
  fi

  # 3) finalize — publishes immutable bytes and charges actual-size quotas.
  # Multi-GB R2 server-side copies can outlive the edge response window (502/524);
  # finalize is idempotent once published, so retry once on 5xx.
  say "Finalizing $name"
  api POST /api/doc/finalize "$final"
  if [ "$STATUS" = 0 ] || [ "$STATUS" = 502 ] || [ "$STATUS" = 504 ] || [ "$STATUS" = 524 ]; then
    say "Finalize got no answer (HTTP $STATUS); checking completion"
    api POST /api/doc/finalize "$final"
  fi
  case "$STATUS" in
    # Until one link shows all files, the next run must find the finished ones:
    # it sends nothing again, and finalize answers the same.
    2*) [ "$TOGETHER" = 1 ] || rm -rf "$job" ;;
    # Refused for good (a cap, a vanished upload): the parts are of no use then.
    4*|507) rm -rf "$job" ;;
  esac
  # The server forgot an upload from an earlier run: begin again, once.
  case "$resumed$STATUS" in 1400|1404|1410) say "Starting over"; file_done; upload_one "$path" "$name"; return ;; esac
  ok || fail_response "$name: finalize"
  file_done
  UPLOADED+=("$id")
  JOB_DIRS+=("$job")
  if [ "$TOGETHER" = 1 ]; then LINKS+=("$dlurl"); return; fi
  local address url
  address=$(address_of "$id")
  if [ "$JSON" = 1 ]; then
    printf '{"id":"%s","address":"%s","url":%s,"rawUrl":%s,"filename":%s,"size":%s,"expiresAt":%s}\n' \
      "$id" "$address" "$(json_str "$dlurl")" "$(json_str "$dlurl?raw=1")" "$(json_str "$name")" "$size" \
      "$(json_field "$BODY" expiresAt)"
    return
  fi
  url=$dlurl
  [ "$RAW" = 1 ] && url="$dlurl?raw=1"
  # At a terminal the address sits beside the URL. Captured or piped stdout
  # keeps only the URL, as callers expect, and the address goes to stderr.
  if [ -t 1 ]; then
    printf '%s\t%s\n' "$url" "$address"
  else
    echo "$url"
    say "$address"
  fi
  [ "$RAW" = 1 ] || say "In a browser this link shows $(viewer_for "$name" "$mime"); programs get the file. $(until_clock "$(json_field "$BODY" expiresAt)")"
}

# "Until Sat 26 Dec, 01:30 IST."
until_clock() {
  local secs=$(( ${1:-0} / 1000 ))
  [ "$secs" -gt 0 ] || return 0
  printf 'Until %s.' "$(date -r "$secs" '+%a %-d %b, %H:%M %Z' 2>/dev/null || date -d "@$secs" '+%a %-d %b, %H:%M %Z')"
}

# --together: one link for everything this command uploaded.
print_collection() {
  local url try i
  for try in 1 2 3 4; do
    api POST /api/collection "{\"ids\":$(uploaded_ids)}"
    [ "$try" -lt 4 ] || break
    case "$STATUS" in 429) sleep 60 ;; 507) break ;; 0|5*) sleep $(( try * 2 )) ;; *) break ;; esac
  done
  if [ "$STATUS" = 404 ]; then # deleted or ended meanwhile: the next run sends these again
    for (( i = 0; i < ${#UPLOADED[@]}; i++ )); do
      case "$BODY" in *"\"${UPLOADED[i]}\""*) rm -rf "${JOB_DIRS[i]}"; unset "LINKS[i]" ;; esac
    done
  fi
  ok || fail_response "one link for ${#UPLOADED[@]} files"
  rm -rf "${JOB_DIRS[@]}"
  LINKS=()
  if [ "$JSON" = 1 ]; then printf '%s\n' "$BODY" | sed -E 's/"id":"([A-Za-z0-9]+)"/"id":"\1","address":"docshare:\/\/\1"/'; return; fi
  url=$(json_field "$BODY" url)
  echo "$url"
  say "$(address_of "$(json_field "$BODY" id)")"
  say "In a browser this link shows all ${#UPLOADED[@]} files; programs get a JSON list. $(until_clock "$(json_field "$BODY" expiresAt)")"
}

# The zip gets the contents of a link, not the link. So before anything is sent,
# stop at a link that leads out of the folder, which may show more than was meant,
# and at one that leads to a folder it is itself in: its zip would have no end.
# Links without a target are left out.
LEFT_OUT=() # their places in the folders to send
check_links() { # check_links <name> <folder> <folder, no link in its path> <its place in the first one> [folder of a link followed to get here]...
  local name=$1 root=$2 folder=$3 place=$4 link shown target around list
  shift 4
  # Through a file: bash 3.2 closes a <(...) only when the outermost function ends,
  # and breaks off without a word when there are more than about 250.
  list=$(mktemp "${TMPDIR:-/tmp}/docshare-links.XXXXXX")
  find "$folder" -type l ! -name .DS_Store ! -name Thumbs.db ! -name desktop.ini -print0 >"$list" || true
  { rm -f "$list"; while IFS= read -r -d '' link; do
    shown="$link -> $(readlink "$link")"
    if [ ! -e "$link" ]; then
      LEFT_OUT+=("$place${link#"$folder"}")
      echo "docshare: $name: left out a link whose target is missing: $shown" >&2
      continue
    fi
    target=$(real_path "$link") || die "$name: cannot follow this link: $shown" "$EX_NOINPUT"
    if [ "$FOLLOW_LINKS" = 0 ]; then
      case "$target/" in "$root"/*) ;; *) die "$name: this link leads out of the folder: $shown. Nothing was sent. To send what it leads to as well, add --follow-links" 65 ;; esac
    fi
    [ -d "$target" ] || continue
    for around in "${link%/*}" "$@"; do
      case "$around/" in "${target%/}/"*) die "$name: this link leads back into its own folder: $shown. Remove it, then run the command again" 65 ;; esac
    done
    check_links "$name" "$root" "$target" "$place${link#"$folder"}" "${link%/*}" "$@"
  done; } <"$list"
}

# Where a link with a target leads in the end. macOS had no "readlink -f" for long.
real_path() {
  local path=$1 next
  if [ -d "$path" ]; then (cd "$path" && pwd -P); return; fi
  while [ -L "$path" ]; do
    next=$(readlink "$path")
    case "$next" in /*) path=$next ;; *) path=${path%/*}/$next ;; esac
  done
  next=$(cd "${path%/*}/" && pwd -P) && printf '%s/%s' "${next%/}" "${path##*/}"
}

folder_path() { # folder_path <dir>
  local dir
  dir=$(cd "$1" && pwd -P) || die "cannot read directory: $1" "$EX_NOINPUT"
  [ "$dir" != / ] || die "refusing to zip the root directory" "$EX_USAGE"
  printf '%s' "$dir"
}

# zip_dir <dir> — zip a directory into $TMPZIP and print the zip's path. The
# archive keeps the folder as its top level, so it unpacks into <dir>/.
# Callers run it in $(...), so the caller creates $TMPZIP for cleanup to see.
zip_dir() {
  local dir parent base out place leave=() follow=-L
  dir=$(folder_path "$1")
  parent=$(dirname "$dir")
  base=$(basename "$dir")
  for place in ${LEFT_OUT[@]+"${LEFT_OUT[@]}"}; do
    # As a pattern that matches only this name; both archivers know the backslash.
    case "$place" in "$dir"/*) leave+=("$(printf '%s' "${place#"${parent%/}/"}" | sed 's/[][\\*?^$]/\\&/g')") ;; esac
  done
  # The signature of a Mac app covers its links: with copies in their place macOS
  # calls the app damaged. So a folder with an app in it keeps its links as links.
  if [ "$FOLLOW_LINKS" = 0 ] && [ -n "$(find "$dir" -type l \( -path '*.app/*' -o -path '*.framework/*' \) -print -quit)" ]; then follow=""; fi
  [ -n "$(find -L "$dir" -type f ! -name .DS_Store -print -quit 2>/dev/null)" ] || die "$1: folder is empty" 65
  out=$(mktemp -d "$TMPZIP/z.XXXXXX")/$base.zip
  say "Zipping $base/"
  # bsdtar notes when each file was last read, and its own first read changes
  # that. Read them before, or the next run's zip is another file and starts over.
  find -L "$dir" -type f -exec head -c 1 {} + >/dev/null 2>&1 || true
  # bsdtar first: macOS's zip leaves the UTF-8 flag off non-ASCII names, so
  # Windows and Python unpack them garbled.
  if command -v bsdtar >/dev/null; then
    (cd "$parent" && bsdtar -a $follow -cf "$out" --exclude .DS_Store --exclude Thumbs.db --exclude desktop.ini ${leave[@]+"${leave[@]/#/--exclude=^}"} "$base") \
      || die "$1: bsdtar failed" 1
  elif command -v zip >/dev/null; then
    # Without the patterns ending in /*, zip would take in a folder that a link with such a name leads to.
    (cd "$parent" && zip -qr -X $([ -n "$follow" ] || echo -y) "$out" "$base" -x '*/.DS_Store' '*/.DS_Store/*' '*/Thumbs.db' '*/Thumbs.db/*' '*/desktop.ini' '*/desktop.ini/*' ${leave[@]+"${leave[@]}"}) \
      || die "$1: zip failed" 1
  else
    die "uploading a directory needs zip or bsdtar on PATH" "$EX_UNAVAILABLE"
  fi
  printf '%s' "$out"
}

cmd_upload() {
  local files=() name="" arg dir
  while [ $# -gt 0 ]; do
    case "$1" in
      --force) FORCE=1 ;;
      --raw) RAW=1 ;;
      --json) JSON=1 ;;
      --make-room) MAKE_ROOM=1 ;;
      --follow-links) FOLLOW_LINKS=1 ;;
      --together) TOGETHER=1 ;;
      -q|--quiet) QUIET=1 ;;
      -n|--name) [ $# -ge 2 ] || die "--name needs a value" "$EX_USAGE"; name=$2; shift ;;
      --name=*) name=${1#--name=} ;;
      -h|--help) usage; exit 0 ;;
      --) shift; files+=("$@"); break ;;
      -) files+=("-") ;;
      -*) die "unknown option: $1 (see --help)" "$EX_USAGE" ;;
      *) files+=("$1") ;;
    esac
    shift
  done
  [ ${#files[@]} -gt 0 ] || { usage >&2; exit "$EX_USAGE"; }
  [ ${#files[@]} -gt 1 ] || TOGETHER=0
  [ "$TOGETHER" = 0 ] || [ ${#files[@]} -le 100 ] || die '--together accepts at most 100 files' "$EX_USAGE"
  for arg in "${files[@]}"; do
    [ "$arg" = - ] || [ -f "$arg" ] || [ -d "$arg" ] || die "no such file: $arg" "$EX_NOINPUT"
    # Before the first upload. Files in /proc have a size only once read.
    [ ! -f "$arg" ] || [ -s "$arg" ] || [ "$(wc -c <"$arg" | tr -d ' ')" != 0 ] || die "$arg: file is empty" 65
    [ "$arg" != - ] && [ -d "$arg" ] || continue
    dir=$(folder_path "$arg")
    check_links "$arg" "$dir" "$dir" "$dir"
  done
  # Finished files wait for the one link, so they are remembered for this very
  # command: another one that sends the same file must not take or forget them,
  # and another server or owner cannot use them.
  [ "$TOGETHER" = 0 ] || TOGETHER_JOBS="t$( { whose; pwd -P; printf '%s\n' "${files[@]}"; } | cksum | tr ' ' -)-"
  for arg in "${files[@]}"; do
    if [ "$arg" = - ]; then
      [ -z "$TMPIN" ] || die "stdin (-) can only be uploaded once" "$EX_USAGE"
      TMPIN=$(mktemp "${TMPDIR:-/tmp}/docshare-stdin.XXXXXX")
      cat >"$TMPIN"
      upload_one "$TMPIN" "${name:-stdin.txt}"
    elif [ -d "$arg" ]; then
      local zip
      [ -n "$TMPZIP" ] || TMPZIP=$(mktemp -d "${TMPDIR:-/tmp}/docshare-zip.XXXXXX")
      zip=$(zip_dir "$arg")
      upload_one "$zip" "$(basename "$zip")"
    else
      upload_one "$arg" "$(basename "$arg")"
    fi
  done
  [ "$TOGETHER" = 0 ] || print_collection
}

# ---------------------------------------------------------------- manage

cmd_ls() {
  local json=0 item kind
  while [ $# -gt 0 ]; do
    case "$1" in --json) json=1 ;; -h|--help) usage; exit 0 ;; *) die "unknown ls option: $1" "$EX_USAGE" ;; esac
    shift
  done
  api GET /api/mine
  ok || fail_response "ls"
  # Give every item its address beside its id.
  if [ "$json" = 1 ]; then
    printf '%s\n' "$BODY" | sed -E 's/"id":"([A-Za-z0-9]+)"/"id":"\1","address":"docshare:\/\/\1"/g'
    return
  fi
  local items
  items=$(json_items "$BODY")
  if [ -z "$items" ]; then echo "docshare: no uploads" >&2; return; fi
  while IFS= read -r item; do
    kind=$(json_field "$item" kind)
    printf '%s\t%s\t%s\t%s\t%s\t%s%s\n' \
      "$(json_field "$item" id)" \
      "$(human_size "$(json_field "$item" size)")" \
      "$(time_left "$(json_field "$item" expiresAt)")" \
      "$( [ "$kind" = image ] && echo "image.$(json_field "$item" format)" || json_field "$item" filename)" \
      "$(json_field "$item" url)" \
      "$(address_of "$(json_field "$item" id)")" \
      "$( [ "$(json_field "$item" matchedBy)" = token ] || printf '\t(not made with your token)' )"
  done <<<"$items"
}

# Accept a docshare://<id> address, a share URL (/d/<id>/..., /i/<id>.webp)
# or a bare id.
id_from() {
  local ref=$1 id
  case "$ref" in
    docshare://*)
      id=${ref#docshare://}
      printf '%s' "$id" | grep -qE '^[A-Za-z0-9]{8,32}$' \
        || die "malformed address: $ref (expected docshare://<id>, where <id> is 8-32 letters and digits)" "$EX_USAGE"
      printf '%s' "$id"; return ;;
    *"/d/"*) id=${ref#*/d/}; id=${id%%[/?#]*} ;;
    *"/c/"*) id=${ref#*/c/}; id=${id%%[/?#]*} ;;
    *"/w/"*) id=${ref#*/w/}; id=${id%%[/?#]*} ;;
    *"/i/"*) id=${ref#*/i/}; id=${id%%.*} ;;
    *) id=$ref ;;
  esac
  printf '%s' "$id" | grep -qE '^[A-Za-z0-9]{8,32}$' || die "not a docshare address, URL or id: $ref (expected docshare://<id>)" "$EX_USAGE"
  printf '%s' "$id"
}

# Read only: resolve an upload to its share URL and show what the server knows
# about it (GET /api/info/<id>). Never writes.
cmd_open() {
  local json=0 browser=0 ref="" id address kind format filename url size expires status secs when
  while [ $# -gt 0 ]; do
    case "$1" in
      --json) json=1 ;;
      --browser) browser=1 ;;
      -h|--help) usage; exit 0 ;;
      -*) die "unknown open option: $1" "$EX_USAGE" ;;
      *) [ -z "$ref" ] || die "open takes one address, got another: $1" "$EX_USAGE"; ref=$1 ;;
    esac
    shift
  done
  [ -n "$ref" ] || die "usage: docshare open <docshare://id | url | id>" "$EX_USAGE"
  id=$(id_from "$ref")
  address=$(address_of "$id")
  api GET "/api/info/$id"
  [ "$STATUS" != 404 ] || die "$address: no such upload (deleted, expired, or never existed)" "$EX_NOINPUT"
  ok || fail_response "open $address"

  kind=$(json_field "$BODY" kind)
  size=$(json_field "$BODY" size)
  expires=$(json_field "$BODY" expiresAt)
  if [ "$kind" = image ]; then
    format=$(json_field "$BODY" format)
    filename="image.$format"
    url="$ENDPOINT/i/$id.$format"
  else
    filename=$(json_field "$BODY" filename)
    [ -n "$filename" ] || filename=$id
    url="$ENDPOINT/d/$id/$(uri_encode "$filename")"
    case "$BODY" in *'"collection":['*) url="$ENDPOINT/c/$id" ;; esac
  fi
  secs=$(( ${expires:-0} / 1000 ))
  if [ "$kind" != image ] && [ "$(json_field "$BODY" finalized)" != true ]; then status=incomplete
  elif [ "$secs" -le "$(date +%s)" ]; then status=expired
  else status=live; fi

  if [ "$json" = 1 ]; then
    printf '{"id":"%s","address":"%s","kind":%s,"url":%s,"filename":%s,"size":%s,"expiresAt":%s,"status":"%s"}\n' \
      "$id" "$address" "$(json_str "${kind:-doc}")" "$(json_str "$url")" "$(json_str "$filename")" \
      "${size:-0}" "${expires:-0}" "$status"
    return
  fi
  when=$(date -u -r "$secs" '+%Y-%m-%d %H:%M UTC' 2>/dev/null || date -u -d "@$secs" '+%Y-%m-%d %H:%M UTC' 2>/dev/null || true)
  printf 'address  %s\nurl      %s\nname     %s\nsize     %s\n' "$address" "$url" "$filename" "$(human_size "${size:-0}")"
  case "$status" in
    live) printf 'status   live, expires %s (%s)\n' "$when" "$(time_left "$expires")" ;;
    expired) printf 'status   expired %s; the server deletes it shortly\n' "$when" ;;
    incomplete) printf 'status   incomplete: the upload was never finalized\n' ;;
  esac
  if [ "$browser" = 1 ]; then
    if command -v open >/dev/null; then open "$url"; elif command -v xdg-open >/dev/null; then xdg-open "$url"; else die "no browser command found" "$EX_UNAVAILABLE"; fi
  fi
}

cmd_rm() {
  local refs=() all=0 ref id files online failed=0
  while [ $# -gt 0 ]; do
    case "$1" in
      --all) all=1 ;;
      -h|--help) usage; exit 0 ;;
      -*) die "unknown rm option: $1" "$EX_USAGE" ;;
      *) refs+=("$1") ;;
    esac
    shift
  done
  if [ "$all" = 1 ]; then
    # Only uploads made with this owner token. With an admin key /api/mine
    # lists everyone's uploads too; those need an explicit `rm <id>`.
    # Links to several files go last: such a link keeps files another one shows.
    local skipped=0 groups=()
    api GET /api/mine
    ok || fail_response "rm --all"
    while IFS= read -r item; do
      [ -n "$item" ] || continue
      if [ "$(json_field "$item" matchedBy)" != token ]; then skipped=$((skipped + 1)); continue; fi
      case "$(json_field "$item" url)" in */c/*) groups+=("$(json_field "$item" id)") ;; *) refs+=("$(json_field "$item" id)") ;; esac
    done <<<"$(json_items "$BODY")"
    [ "$skipped" = 0 ] || echo "docshare: skipped $skipped upload(s) not made with your owner token; delete them by id if they are yours" >&2
    refs+=(${groups[@]+"${groups[@]}"})
    [ ${#refs[@]} -gt 0 ] || { echo "docshare: no uploads to delete" >&2; return; }
  fi
  [ ${#refs[@]} -gt 0 ] || die "usage: docshare rm <url|id>... | --all" "$EX_USAGE"
  for ref in "${refs[@]}"; do
    id=$(id_from "$ref")
    api POST /api/delete "{\"id\":\"$id\"}"
    files=$(json_field "$BODY" files)
    if ok; then
      case "$files" in ''|0) echo "deleted $id" ;; 1) echo "deleted $id and its file" ;; *) echo "deleted $id and its $files files" ;; esac
    elif [ "$STATUS" = 404 ]; then echo "docshare: $id: already gone" >&2
    else
      failed=1
      online=$(printf '%s' "$BODY" | grep -oE '"stillOnline":\[.*' | grep -oE '"url":"[^"]*","reason":"[^"]*"' | sed -E 's/^"url":"(.*)","reason":"(.*)"$/  \1 (\2)/') || true
      if [ -n "$online" ]; then
        printf 'docshare: %s: %s deleted, but still online:\n%s\ndocshare: hint: %s\n' "$id" "$files" "$online" "$(json_field "$BODY" hint)" >&2
      else
        echo "docshare: $id: delete failed (HTTP $STATUS) $(json_field "$BODY" error)" >&2
      fi
    fi
  done
  [ "$failed" = 0 ] || exit "$EX_SERVER"
}

cmd_usage() {
  local json=0
  while [ $# -gt 0 ]; do
    case "$1" in --json) json=1 ;; -h|--help) usage; exit 0 ;; *) die "unknown usage option: $1" "$EX_USAGE" ;; esac
    shift
  done
  api GET /api/usage
  ok || fail_response "usage"
  if [ "$json" = 1 ]; then printf '%s\n' "$BODY"; return; fi
  local daily storage
  daily=$(printf '%s' "$BODY" | grep -oE '"daily":\{[^}]*\}')
  storage=$(printf '%s' "$BODY" | grep -oE '"storage":\{[^}]*\}')
  printf 'today:   %s/%s uploads, %s/%s (resets 00:00 UTC)\n' \
    "$(json_field "$daily" count)" "$(json_field "$daily" countMax)" \
    "$(human_size "$(json_field "$daily" bytes)")" "$(human_size "$(json_field "$daily" bytesMax)")"
  printf 'storage: %s/%s service-wide\n' \
    "$(human_size "$(json_field "$storage" used)")" "$(human_size "$(json_field "$storage" cap)")"
  local max
  max=$(json_field "$BODY" docMax)
  [ -z "$max" ] || printf 'max file: %s%s\n' "$(human_size "$max")" \
    "$( [ "$(json_field "$BODY" admin)" = true ] && echo ' (admin)' )"
}

cmd_make_room() {
  local bytes=0 dry=false fits="nothing to delete; the upload already fits"
  while [ $# -gt 0 ]; do
    case "$1" in
      --dry-run) dry=true ;;
      -h|--help) usage; exit 0 ;;
      *[!0-9]*|'') die "make-room takes a byte count, got: $1" "$EX_USAGE" ;;
      *) bytes=$1 ;;
    esac
    shift
  done
  [ "$bytes" -gt 0 ] || fits="nothing deleted. To make room for a file, give its size in bytes: docshare make-room 50000000"
  api POST /api/make-room "{\"bytes\":$bytes,\"dryRun\":$dry}"
  ok || { report_deleted "$BODY" wouldDelete "deleting all of these would still not be enough"; fail_response "make-room"; }
  if [ "$dry" = true ]; then
    report_deleted "$BODY" wouldDelete "would delete"
    printf '%s' "$BODY" | grep -q '"wouldDelete":\[\]' && echo "docshare: $fits" >&2
  else
    report_deleted "$BODY" deleted "deleted"
    printf '%s' "$BODY" | grep -q '"deleted":\[\]' && echo "docshare: $fits" >&2
  fi
  return 0
}

# ---------------------------------------------------------------- main

RAW=0
JSON=0
MAKE_ROOM=0 # 1: asked for; then "safe" or "refused", see upload_one
FOLLOW_LINKS=0
QUIET=0
TOGETHER=0
TOGETHER_JOBS="" # the start of the names of its jobs

[ $# -gt 0 ] || { usage >&2; exit "$EX_USAGE"; }
case "$1" in
  -h|--help|help) usage ;;
  ls|list) shift; cmd_ls "$@" ;;
  open|info) shift; cmd_open "$@" ;;
  rm|delete) shift; cmd_rm "$@" ;;
  usage|quota) shift; cmd_usage "$@" ;;
  make-room) shift; cmd_make_room "$@" ;;
  # An address opens (read only); it never uploads.
  docshare://*) cmd_open "$@" ;;
  # A file literally named like a subcommand still uploads: `docshare ./ls`.
  *) cmd_upload "$@" ;;
esac
