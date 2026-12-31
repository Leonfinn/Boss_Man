#!/usr/bin/env bash
# One rule for every call publish.yml and release.yml make to an outside service (BOS-4141): a container registry,
# GitHub's API, git and release servers, or Sigstore. A brief fault on the other side is retried (HTTP 429 or 5xx, a
# timeout, a dropped connection, a registry's permission service tripping); a real refusal fails at once (401/403,
# denied, not found, an invalid or missing signature, a bad flag, a build error), because a retry cannot heal it.
# Before this, each helper had its own list and each red main run taught one of them one more message (BOS-3366,
# BOS-3376, BOS-3478, BOS-3988, BOS-4128, BOS-4213); now the list lives here and scripts/retry-external.test.sh tests it.
#
#   scripts/retry-external.sh [--allow-not-found] [--stream] [--tries N] [--pause S] [--label NAME] -- <command> [args...]
#       Runs the command. Its stdout is kept per try and printed only for the try that worked, so a caller's "$(...)"
#       never holds two tries' output; its stderr is shown after each try. --stream lets the output through live
#       instead (stderr folded into stdout), for long builds whose output is the log.
#       Exit: 0 when a try worked; the command's own exit status on a refusal (no retry); 75 when every try failed on a
#       transient fault, so a caller can tell "the service kept failing" (fail loudly) from "the service said no".
#   scripts/retry-external.sh --is-transient [--allow-not-found] <log file>
#       Exit 0 when the log names a transient fault, 1 when not: the same rule for helpers that need their own loop
#       (docker-login.sh's token on stdin, pull-buildkit.sh's bursts, push-image.sh and cosign-sign.sh's live output,
#       install-cosign.sh's download).
#
#   --allow-not-found   also retry "not found" / "manifest unknown" / 404. Only for a tag written a moment ago, which a
#                       registry can report missing for a few seconds (BOS-2768); never for anything else.
#   --tries N           tries in all (default RETRY_TRIES, else 4)
#   --pause S           seconds before the second try, doubled before each next one (default RETRY_PAUSE, else 20:
#                       20, 40 and 80 s, about 2.5 minutes in all). Tests set RETRY_PAUSE=0.
#   --label NAME        what the log lines call the command (default its first two words)
#
# It never prints the command's arguments; still, pass a secret on stdin or in the environment, never as an argument.
# Safe to run twice: it only runs the command again, so wrap only commands that are safe to repeat.
set -euo pipefail

# A transient fault, as the tools print it. Matched without case. Keep each line's source in its comment.
TRANSIENT_RE='giving up after [0-9]+ attempt'                     # cosign's Rekor/Fulcio client gave up (BOS-4128)
TRANSIENT_RE+='|status( code)?:? (429|5[0-9][0-9])([^0-9]|$)'     # docker "unexpected HTTP status: 500", "status 503"
TRANSIENT_RE+='|HTTP (429|5[0-9][0-9])([^0-9]|$)'                 # gh "HTTP 502: Bad Gateway", git "RPC failed; HTTP 504"
TRANSIENT_RE+='|returned error: (429|5[0-9][0-9])'                # curl and git over HTTPS
TRANSIENT_RE+='|request to [^ ]+: (429|5[0-9][0-9])'              # BuildKit "unexpected status from PUT request to ...: 503"
TRANSIENT_RE+='|\[(429|5[0-9][0-9])\]'                            # cosign's Rekor client "[POST /api/v1/log/entries][503]"
TRANSIENT_RE+='|too ?many ?requests|secondary rate limit'         # a 429 in words; Docker Hub's "toomanyrequests"
TRANSIENT_RE+='|internal ?server ?error|bad ?gateway|service ?unavailable|gateway ?time-?out'
TRANSIENT_RE+='|authzd|circuit breaker|twirp error internal'      # ghcr.io's permission service tripped (BOS-3478)
TRANSIENT_RE+='|httpReadSeeker: failed open'                      # ghcr.io's blob host dropped one download (BOS-3988)
TRANSIENT_RE+='|blob unknown to registry'                         # ghcr.io lost blobs during a push (BOS-5240)
TRANSIENT_RE+='|: EOF$|unexpected EOF|early EOF|broken pipe|remote end hung up|RPC failed|unexpected disconnect'
TRANSIENT_RE+='|handshake (timeout|failure)|gnutls_handshake|i/o timeout|context deadline exceeded|Client\.Timeout exceeded'
TRANSIENT_RE+='|timed out|timeout awaiting'
TRANSIENT_RE+='|connection (reset|refused|closed)|temporary failure|network is unreachable|no such host|could not resolve host'
TRANSIENT_RE+='|dial tcp|failed to connect'
# "Not found", retried only with --allow-not-found.
NOT_FOUND_RE='not found|manifest unknown|name unknown|HTTP 404|status( code)?:? 404|returned error: 404'

usage() {
  echo "usage: scripts/retry-external.sh [--allow-not-found] [--stream] [--tries N] [--pause S] [--label NAME] -- <command> [args...]" >&2
  echo "       scripts/retry-external.sh --is-transient [--allow-not-found] <log file>" >&2
  exit 2
}

# is_transient <log> <allow not found: 0|1>
is_transient() {
  if grep -qiE "$TRANSIENT_RE" "$1"; then return 0; fi
  [ "$2" = 1 ] && grep -qiE "$NOT_FOUND_RE" "$1"
}

allow_nf=0 stream=0 check=0 label=""
tries="${RETRY_TRIES:-4}" pause="${RETRY_PAUSE:-20}"
while (($# > 0)); do
  case "$1" in
    --allow-not-found) allow_nf=1; shift ;;
    --stream) stream=1; shift ;;
    --is-transient) check=1; shift ;;
    --tries) (($# >= 2)) || usage; tries="$2"; shift 2 ;;
    --pause) (($# >= 2)) || usage; pause="$2"; shift 2 ;;
    --label) (($# >= 2)) || usage; label="$2"; shift 2 ;;
    --) shift; break ;;
    -*) echo "retry-external: unknown option $1" >&2; usage ;;
    *) break ;;
  esac
done

if [ "$check" = 1 ]; then
  (($# == 1)) || usage
  [ -r "$1" ] || { echo "retry-external: cannot read log file $1" >&2; exit 2; }
  is_transient "$1" "$allow_nf"
  exit
fi

(($# > 0)) || usage
[[ "$tries" =~ ^[1-9][0-9]*$ ]] || { echo "retry-external: --tries must be a whole number of 1 or more, got '$tries'" >&2; exit 2; }
[[ "$pause" =~ ^[0-9]+$ ]] || { echo "retry-external: --pause must be a whole number of seconds, got '$pause'" >&2; exit 2; }
[ -n "$label" ] || label="$1${2:+ $2}"

out="$(mktemp)"; err="$(mktemp)"
trap 'rm -f "$out" "$err"' EXIT

for ((i = 1; i <= tries; i++)); do
  rc=0
  if [ "$stream" = 1 ]; then
    # Live: the output is the job log; a copy is kept to tell a transient fault from a refusal.
    "$@" 2>&1 | tee "$err" || rc=${PIPESTATUS[0]}
  else
    "$@" >"$out" 2>"$err" || rc=$?
    cat "$err" >&2
  fi
  if [ "$rc" = 0 ]; then
    [ "$stream" = 1 ] || cat "$out"
    exit 0
  fi
  if ! is_transient "$err" "$allow_nf"; then
    echo "retry-external: $label failed (exit $rc), and not on a transient fault (HTTP 429/5xx, a timeout, a dropped connection); not retrying" >&2
    exit "$rc"
  fi
  if ((i < tries)); then
    wait_s=$((pause * (1 << (i - 1))))
    echo "retry-external: $label failed on a transient fault (try $i/$tries); retrying in ${wait_s}s" >&2
    sleep "$wait_s"
  fi
done
echo "retry-external: $label still failed after $tries tries, each on a transient fault; the service kept failing" >&2
exit 75
