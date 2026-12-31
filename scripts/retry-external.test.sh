#!/usr/bin/env bash
# Tests for scripts/retry-external.sh (BOS-4141), the one rule for outside calls in publish.yml and release.yml: which
# errors are transient (retried) and which are refusals (fail at once), how the runner retries, and a guard over the two
# workflows and their scripts that fails when an outside call is added without it. A stub command; no network.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/retry-external.sh"
wfdir="$here/../.github/workflows"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "retry-external.test.sh: FAIL: $*"; exit 1; }

# --- the classifier -----------------------------------------------------------------------------------------------------
# Real lines from red main runs (the ticket in brackets) and from the tools' documented errors.
transient_lines=(
  'Error response from daemon: Get "https://ghcr.io/token": EOF'                                                    # BOS-3366
  'ERROR: Head "https://registry-1.docker.io/v2/moby/buildkit/manifests/buildx-stable-1": Get "https://auth.docker.io/token": net/http: TLS handshake timeout' # BOS-3376
  'failed to push ghcr.io/example/x: denied: permission_denied: unable to connect to authzd server: twirp error internal: circuit breaker rejected the call' # BOS-3478
  'error calling Provenance: failed to copy: httpReadSeeker: failed open'                                         # BOS-3988
  'unknown: blob unknown to registry - sha256:0'                                                                  # BOS-5240
  'signing digest: Post "https://rekor.sigstore.dev/api/v1/log/entries": POST https://rekor.sigstore.dev/api/v1/log/entries giving up after 4 attempt(s)' # BOS-4128
  'docker: Error response from daemon: Head "https://registry-1.docker.io/v2/library/registry/manifests/2.8.3": received unexpected HTTP status: 500 Internal Server Error' # BOS-4213
  'Error: signing [ghcr.io/x@sha256:0]: [POST /api/v1/log/entries][503] createLogEntryDefault'
  'Error response from daemon: toomanyrequests: You have reached your pull rate limit.'
  'ERROR: failed to push ghcr.io/x: unexpected status from PUT request to https://ghcr.io/v2/x/manifests/sha256:0: 429 Too Many Requests'
  'HTTP 502: Bad Gateway (https://api.github.com/repos/acme/boss-man/releases)'
  'HTTP 429: You have exceeded a secondary rate limit (https://api.github.com/graphql)'
  'HTTP 504: Gateway Timeout (https://uploads.github.com/repos/acme/boss-man/releases/1/assets)'
  'curl: (22) The requested URL returned error: 503'
  'curl: (28) Operation timed out after 120001 milliseconds with 0 bytes received'
  'curl: (6) Could not resolve host: github.com'
  "fatal: unable to access 'https://github.com/acme/boss-man/': The requested URL returned error: 500"
  'error: RPC failed; HTTP 504 curl 22 The requested URL returned error: 504'
  'fatal: the remote end hung up unexpectedly'
  'Get "https://ghcr.io/v2/": context deadline exceeded (Client.Timeout exceeded while awaiting headers)'
  'dial tcp 140.82.112.33:443: i/o timeout'
  'read tcp 10.1.0.4:5000->140.82.112.33:443: read: connection reset by peer'
  'Error: getting key from Fulcio: Post "https://fulcio.sigstore.dev/api/v2/signingCert": unexpected EOF'
  'Error: status code 503 from TUF repository'
)
refusal_lines=(
  'Error response from daemon: Get "https://registry-1.docker.io/v2/": unauthorized: incorrect username or password'
  'Error response from daemon: Get "https://ghcr.io/v2/": denied: denied'
  'ERROR: failed to push ghcr.io/example/boss-man-server: denied: permission_denied: write_package'
  'Error: getting key from Fulcio: status 403 Forbidden: missing id-token permission'
  'Error: no matching signatures: none of the expected identities matched what was in the certificate'
  'Error: signing [ghcr.io/x@sha256:0]: MANIFEST_UNKNOWN: manifest unknown'
  'ERROR: ghcr.io/me/boss-man-server:sha-000000000000: not found'
  'HTTP 401: Bad credentials (https://api.github.com/repos/acme/boss-man)'
  'HTTP 403: Resource not accessible by integration (https://api.github.com/repos/acme/boss-man/releases)'
  'HTTP 422: Validation Failed (https://api.github.com/repos/acme/boss-man/releases) Release.tag_name already exists'
  'release not found'
  'curl: (22) The requested URL returned error: 404'
  'Error: unknown flag: --bogus'
  'ERROR: failed to solve: process "/bin/sh -c pnpm build" did not complete successfully: exit code: 1'
  'Error: invalid signature when validating ASN.1 encoded signature'
  'ERROR: failed to solve: process "/bin/sh -c cat <<EOF > /tmp/x" did not complete successfully: exit code: 1'
)
for line in "${transient_lines[@]}"; do
  printf '%s\n' "$line" >"$t/log"
  "$script" --is-transient "$t/log" || fail "not seen as transient: $line"
done
for line in "${refusal_lines[@]}"; do
  printf '%s\n' "$line" >"$t/log"
  "$script" --is-transient "$t/log" && fail "a refusal seen as transient: $line"
done
# "Not found" is transient only with --allow-not-found (a tag written a moment ago, BOS-2768), and a refusal still is not.
printf 'ERROR: ghcr.io/me/x:sha-1: not found\n' >"$t/log"
"$script" --is-transient --allow-not-found "$t/log" || fail "--allow-not-found must retry 'not found'"
printf 'MANIFEST_UNKNOWN: manifest unknown\n' >"$t/log"
"$script" --is-transient --allow-not-found "$t/log" || fail "--allow-not-found must retry 'manifest unknown'"
printf 'denied: denied\n' >"$t/log"
"$script" --is-transient --allow-not-found "$t/log" && fail "--allow-not-found must not retry 'denied'"
rc=0; "$script" --is-transient "$t/nothing-here" 2>"$t/err" || rc=$?
[ "$rc" = 2 ] || fail "a missing log file must be a usage error (2), got $rc"
grep -q 'cannot read log file' "$t/err" || fail "missing log error not explained: $(cat "$t/err")"

# --- the runner ---------------------------------------------------------------------------------------------------------
# A stub that fails its first STUB_FAILS calls with STUB_ERROR on stderr (and half-written output on stdout), then prints
# "result".
mkdir -p "$t/bin"
cat >"$t/bin/stub" <<'SH'
#!/usr/bin/env bash
count=0
[ -f "$STUB_COUNT" ] && count="$(cat "$STUB_COUNT")"
count=$((count + 1))
printf '%s\n' "$count" >"$STUB_COUNT"
if (( count <= STUB_FAILS )); then
  echo "partial output of try $count"
  echo "$STUB_ERROR" >&2
  exit "${STUB_RC:-1}"
fi
echo "result"
SH
chmod +x "$t/bin/stub"
run() { # [retry-external options...] -- runs the stub; stdout to $t/out, stderr to $t/err
  rm -f "$t/count"
  ( PATH="$t/bin:$PATH" STUB_COUNT="$t/count" RETRY_PAUSE=0 "$script" "$@" ) >"$t/out" 2>"$t/err"
}
calls() { if [ -f "$t/count" ]; then cat "$t/count"; else echo 0; fi; }

# Two 503s, then success: three calls, and stdout holds only the winning try's output (a caller's "$(...)" stays clean).
STUB_FAILS=2 STUB_ERROR='HTTP 503: Service Unavailable' run -- stub || fail "two 503s were not retried: $(cat "$t/err")"
[ "$(calls)" = 3 ] || fail "expected 3 calls, got $(calls)"
[ "$(cat "$t/out")" = result ] || fail "stdout must hold only the successful try's output, got: $(cat "$t/out")"
grep -q 'try 1/4' "$t/err" || fail "the retry must be reported: $(cat "$t/err")"
grep -q 'HTTP 503' "$t/err" || fail "the command's own error must be shown: $(cat "$t/err")"

# A refusal: one call, the command's own exit status, its error shown, and the no-retry line.
rc=0; STUB_FAILS=9 STUB_RC=4 STUB_ERROR='HTTP 403: Resource not accessible by integration' run --label "gh api" -- stub || rc=$?
[ "$rc" = 4 ] || fail "a refusal must keep the command's exit status (4), got $rc"
[ "$(calls)" = 1 ] || fail "a refusal was retried: $(calls) calls"
grep -q 'gh api failed (exit 4), and not on a transient fault' "$t/err" || fail "the no-retry line is missing: $(cat "$t/err")"
[ -s "$t/out" ] && fail "a failed try's stdout must not be printed: $(cat "$t/out")"

# A fault that outlasts every try: exactly --tries calls, then exit 75 (\"the service kept failing\").
rc=0; STUB_FAILS=99 STUB_ERROR='dial tcp: i/o timeout' run --tries 3 -- stub || rc=$?
[ "$rc" = 75 ] || fail "running out of tries must exit 75, got $rc"
[ "$(calls)" = 3 ] || fail "expected 3 calls with --tries 3, got $(calls)"
grep -q 'still failed after 3 tries' "$t/err" || fail "the give-up line is missing: $(cat "$t/err")"
# RETRY_TRIES is the default number of tries.
rc=0; STUB_FAILS=99 STUB_ERROR='502 Bad Gateway' RETRY_TRIES=2 run -- stub || rc=$?
[ "$rc" = 75 ] || fail "RETRY_TRIES=2 must exit 75, got $rc"
[ "$(calls)" = 2 ] || fail "RETRY_TRIES=2 must give 2 calls, got $(calls)"

# "Not found" fails at once, unless --allow-not-found.
rc=0; STUB_FAILS=1 STUB_ERROR='ERROR: ghcr.io/me/x:sha-1: not found' run -- stub || rc=$?
[ "$rc" = 1 ] || fail "'not found' without --allow-not-found must exit 1, got $rc"
[ "$(calls)" = 1 ] || fail "'not found' without --allow-not-found must fail at once, got $(calls) calls"
STUB_FAILS=1 STUB_ERROR='ERROR: ghcr.io/me/x:sha-1: not found' run --allow-not-found -- stub || fail "--allow-not-found must retry: $(cat "$t/err")"
[ "$(calls)" = 2 ] || fail "--allow-not-found: expected 2 calls, got $(calls)"

# --stream: output is let through live (each try's), and a transient fault is still told from a refusal.
STUB_FAILS=1 STUB_ERROR='unexpected status from PUT request to https://ghcr.io/v2/x: 503 Service Unavailable' run --stream -- stub || fail "--stream must retry a 503"
grep -q 'partial output of try 1' "$t/out" || fail "--stream must let try 1's output through: $(cat "$t/out")"
grep -q '^result$' "$t/out" || fail "--stream must let the winning try's output through: $(cat "$t/out")"
rc=0; STUB_FAILS=9 STUB_RC=3 STUB_ERROR='ERROR: failed to solve: Dockerfile:3' run --stream -- stub || rc=$?
[ "$rc" = 3 ] || fail "--stream: a build error must keep its status (3), got $rc"
[ "$(calls)" = 1 ] || fail "--stream: a build error must fail at once, got $(calls) calls"

# Arguments with spaces reach the command unchanged; the arguments are never printed.
cat >"$t/bin/argstub" <<'SH'
#!/usr/bin/env bash
printf '[%s]' "$@"
SH
chmod +x "$t/bin/argstub"
run -- argstub "a b" 's3cr3t-like' || fail "argstub failed"
[ "$(cat "$t/out")" = '[a b][s3cr3t-like]' ] || fail "arguments were changed: $(cat "$t/out")"
STUB_FAILS=9 STUB_ERROR='HTTP 401: Bad credentials' run -- stub --token s3cr3t-like || true
grep -q 's3cr3t-like' "$t/err" && fail "an argument was printed in the log: $(cat "$t/err")"

# Usage errors (exit 2) never run the command.
for bad in "" "--tries 0 -- stub" "--pause x -- stub" "--bogus -- stub" "--"; do
  rc=0
  # shellcheck disable=SC2086  # each case is a list of words
  STUB_FAILS=0 run $bad || rc=$?
  [ "$rc" = 2 ] || fail "usage error expected for '$bad', got $rc"
  [ "$(calls)" = 0 ] || fail "the command ran on a usage error '$bad'"
done

# The waits double: 1, 2, then 4 s with --pause 1 (a fake sleep records them).
cat >"$t/bin/sleep" <<'SH'
#!/usr/bin/env bash
[ -z "${SLEEP_LOG:-}" ] || echo "$1" >>"$SLEEP_LOG"
SH
chmod +x "$t/bin/sleep"
rm -f "$t/sleeps"
( PATH="$t/bin:$PATH" STUB_COUNT="$t/count" SLEEP_LOG="$t/sleeps" STUB_FAILS=99 STUB_ERROR='503 Service Unavailable' "$script" --pause 1 -- stub ) >"$t/out" 2>"$t/err" || true
[ "$(tr '\n' ' ' <"$t/sleeps")" = "1 2 4 " ] || fail "waits must double (1 2 4), got: $(tr '\n' ' ' <"$t/sleeps")"

# --- the guard: every outside call in the two workflows and their scripts goes through a retry -------------------------
# BOS-2300: GitHub's before-review CI runs this branch's tests against MAIN's workflow files, so the workflow checks run
# only once a file carries retry-external.sh; once it does, a bare outside call is a failure.
# shellcheck disable=SC2016  # literal $( in regex
outside='(^|[[:space:]"$(])(docker buildx imagetools|docker pull|cosign verify(-blob)?|gh (release|api))([[:space:]]|$)'
bare_calls() { # <file>: non-comment lines making an outside call without a retry helper
  grep -nE "$outside" "$1" | grep -vE '^[0-9]+:[[:space:]]*#' | grep -v 'retry-external.sh' | grep -v '::error' | grep -v '# retry-checked' || true
}
for wf in publish.yml release.yml; do
  f="$wfdir/$wf"
  grep -q 'retry-external.sh' "$f" || continue
  bare="$(bare_calls "$f")"
  [ -z "$bare" ] || fail "$wf makes an outside call without scripts/retry-external.sh: $bare"
  bare_create="$(grep -nE '^[^#]*gh release create' "$f" | grep -v '::error' || true)"
  [ -z "$bare_create" ] || fail "$wf creates the release with bare gh release create; use scripts/release-create.sh: $bare_create"
done
pub="$wfdir/publish.yml"
if grep -q 'retry-external.sh' "$pub"; then
  # Image builds pull base images: through push-image.sh, never bare.
  b="$(grep -nE '^[^#]*docker (buildx )?build ' "$pub" | grep -v 'publish-tools/scripts/push-image.sh' || true)"
  [ -z "$b" ] || fail "publish.yml builds without push-image.sh: $b"
  # Helpers with outside calls run from the workflow's own commit (BOS-3497), never the possibly older checkout.
  b="$(grep -nE '(^|[[:space:]"(])scripts/(retry-external|pull-buildkit|docker-login|install-cosign|cosign-sign|push-image)\.sh' "$pub" || true)"
  [ -z "$b" ] || fail "publish.yml runs a retry helper from the checkout: $b"
  b="$(grep -nE '(^|[[:space:]"(])scripts/publish-images\.sh (copy|verify|digest|release-json)' "$pub" || true)"
  [ -z "$b" ] || fail "publish.yml runs publish-images.sh's registry commands from the checkout: $b"
  # Every job's one fetch of the helpers retries a transient fault itself (retry-external.sh is not there yet).
  fetches="$(grep -c 'git fetch' "$pub")"; loops="$(grep -c 'for try in 1 2 3 4; do' "$pub")"
  [ "$fetches" = "$loops" ] || fail "publish.yml: every git fetch must sit in the retry loop ($fetches fetches, $loops loops)"
  # The helpers step comes first in each job (after checkout), so every later step can use retry-external.sh.
  awk '
    /^  [a-zA-Z0-9_-]+:$/ { job = $1; first[job] = 0 }
    /- name: / { if (job != "" && !first[job]) { first[job] = $0 } }
    END { for (j in first) if (j == "build:" || j == "merge:") if (first[j] !~ /Take the publish helpers/) { print j; bad = 1 } ; exit bad }
  ' "$pub" || fail "publish.yml: 'Take the publish helpers' must be the first named step of build and merge"
  # The loop's own pattern sees git's transient errors, and so does the shared list (they cannot drift apart unseen).
  pat="$(grep -m1 -oE "grep -qiE '[^']+' \"\\\$RUNNER_TEMP/fetch.err\"" "$pub" | sed -E "s/^grep -qiE '([^']+)'.*/\1/")"
  [ -n "$pat" ] || fail "publish.yml: could not read the fetch loop's pattern"
  for line in "fatal: unable to access 'https://github.com/a/b/': The requested URL returned error: 503" \
    'error: RPC failed; HTTP 504 curl 22 The requested URL returned error: 504' 'fatal: the remote end hung up unexpectedly' \
    'fatal: unable to access '"'"'https://github.com/a/b/'"'"': Could not resolve host: github.com' \
    'fatal: unable to access '"'"'https://github.com/a/b/'"'"': Failed to connect to github.com port 443 after 130000 ms: Connection timed out'; do
    printf '%s\n' "$line" >"$t/log"
    grep -qiE "$pat" "$t/log" || fail "publish.yml's fetch loop does not retry: $line"
    "$script" --is-transient "$t/log" || fail "the shared list does not see git's transient error: $line"
  done
  printf '%s\n' "fatal: remote error: upload-pack: not our ref 0123456789abcdef0123456789abcdef01234567" >"$t/log"
  grep -qiE "$pat" "$t/log" && fail "publish.yml's fetch loop retries a refusal"
fi
# The scripts the workflows run: every outside call goes through retry-external.sh ($RETRY), or is marked
# "# retry-checked" where the script classifies each failure itself.
for s in publish-images.sh release-pick.sh release-docs-gate.sh release-create.sh release-publish.sh; do
  bare="$(grep -nE "$outside" "$here/$s" | grep -vE '^[0-9]+:[[:space:]]*#' | grep -vE 'RETRY|retry-external' | grep -v '# retry-checked' || true)"
  [ -z "$bare" ] || fail "scripts/$s makes an outside call without retry-external.sh: $bare"
done

echo "retry-external.test.sh: ok"
