#!/usr/bin/env bash
# Checks pull-buildkit.sh's retry behaviour with a stub `docker` on PATH (BOS-3376). No registry is contacted.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/pull-buildkit.sh"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

# A stub docker that fails the first $1 pulls, then succeeds. Records each call's args.
# The error is the one the real run showed (BOS-3376): Docker Hub's auth endpoint dropped with a TLS handshake timeout.
mkstub() {
  local fails="$1"
  mkdir -p "$t/bin"
  cat >"$t/bin/docker" <<'SH'
#!/usr/bin/env bash
count=0
[ -f "$STUB_COUNT" ] && count="$(cat "$STUB_COUNT")"
count=$((count + 1))
printf '%s\n' "$count" >"$STUB_COUNT"
printf '%s\n' "$*" >>"$STUB_ARGS"
if (( count <= STUB_FAILS )); then
  if [[ -n ${STUB_REFUSE:-} ]]; then
    echo "Error response from daemon: pull access denied for moby/buildkit, repository does not exist or may require 'docker login'" >&2
  elif [[ -n ${STUB_UNAUTH:-} ]]; then
    # The line main's CI printed on 16 Dec 2026 (BOS-4344): an anonymous pull, before any login.
    echo "Error response from daemon: Head \"https://registry-1.docker.io/v2/moby/buildkit/manifests/buildx-stable-1\": unauthorized: incorrect username or password" >&2
  elif [[ -n ${STUB_HTTP:-} ]]; then
    # The line main's CI printed on 11 Dec 2026 (BOS-4213), with the status swapped in.
    echo "docker: Error response from daemon: Head \"https://registry-1.docker.io/v2/library/registry/manifests/2.8.3\": received unexpected HTTP status: $STUB_HTTP" >&2
  elif [[ -n ${STUB_LINE:-} ]]; then
    echo "$STUB_LINE" >&2
  else
    echo "ERROR: Error response from daemon: Head \"https://registry-1.docker.io/v2/moby/buildkit/manifests/buildx-stable-1\": Get \"https://auth.docker.io/token?scope=repository%3Amoby%2Fbuildkit%3Apull\": net/http: TLS handshake timeout" >&2
  fi
  exit 1
fi
echo "buildx-stable-1: Pull complete"
SH
  chmod +x "$t/bin/docker"
  export STUB_FAILS="$fails" STUB_COUNT="$t/count" STUB_ARGS="$t/args"
  rm -f "$t/count" "$t/args"
}

run() {
  ( PATH="$t/bin:$PATH" PULL_BUILDKIT_PAUSE=0 PULL_BUILDKIT_GAP=0 STUB_REFUSE="${STUB_REFUSE:-}" STUB_HTTP="${STUB_HTTP:-}" STUB_UNAUTH="${STUB_UNAUTH:-}" STUB_LINE="${STUB_LINE:-}" bash "$script" ) >"$t/out" 2>&1
}

# A transient failure is retried and the pull then succeeds.
mkstub 2
run || fail "two transient failures were not retried: $(cat "$t/out")"
grep -q "buildx-stable-1 is ready" "$t/out" || fail "no success after retry: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 3 ] || fail "expected 3 pull attempts, got $(wc -l <"$t/args")"
grep -q -- "pull moby/buildkit:buildx-stable-1" "$t/args" || fail "wrong docker args: $(cat "$t/args")"

# A pull that succeeds only in the second burst (after 5 failures) still succeeds: a failure from the first
# burst must not stick and make a later success look like a failure.
mkstub 5
run || fail "a success in the second burst failed: $(cat "$t/out")"
grep -q "buildx-stable-1 is ready" "$t/out" || fail "no success after second burst: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 6 ] || fail "expected 5+1 = 6 pull attempts, got $(wc -l <"$t/args")"

# A pull that succeeds only in the third burst (after 5+6 failures) still succeeds.
mkstub 11
run || fail "a success in the third burst failed: $(cat "$t/out")"
grep -q "buildx-stable-1 is ready" "$t/out" || fail "no success after third burst: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 12 ] || fail "expected 5+6+1 = 12 pull attempts, got $(wc -l <"$t/args")"

# A single success needs no retry.
mkstub 0
run || fail "a clean pull failed: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 1 ] || fail "a clean pull was retried: $(wc -l <"$t/args") attempts"

# A refusal (wrong tag, no access) is not a network drop: it is not retried and docker's own error is shown.
mkstub 999
STUB_REFUSE=1 run && fail "a pull refusal passed"
[ "$(wc -l <"$t/args")" -eq 1 ] || fail "a refusal was retried: $(wc -l <"$t/args") attempts"
grep -q "pull access denied" "$t/out" || fail "docker's own error is not shown: $(cat "$t/out")"
grep -q "was refused" "$t/out" || fail "the refusal message is missing: $(cat "$t/out")"

# Docker Hub answering the manifest request with a 500 is a registry fault that heals: retried (BOS-4213), and the
# image named by PULL_BUILDKIT_IMAGE (the CI step's registry:2.8.3) is the one pulled.
mkstub 2
STUB_HTTP="500 Internal Server Error" PULL_BUILDKIT_IMAGE=registry:2.8.3 run || fail "a 500 from the registry was not retried: $(cat "$t/out")"
grep -q "registry:2.8.3 is ready" "$t/out" || fail "no success after a 500: $(cat "$t/out")"
grep -q -- "pull registry:2.8.3" "$t/args" || fail "wrong image pulled: $(cat "$t/args")"
[ "$(wc -l <"$t/args")" -eq 3 ] || fail "expected 3 attempts after two 500s, got $(wc -l <"$t/args")"

# Docker Hub answering an anonymous pull with "unauthorized: incorrect username or password" (BOS-4344) is its token
# service failing, not a credential problem (no login comes before this step): retried until the pull works.
mkstub 2
STUB_UNAUTH=1 run || fail "an anonymous-pull unauthorized was not retried: $(cat "$t/out")"
grep -q "buildx-stable-1 is ready" "$t/out" || fail "no success after an unauthorized: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 3 ] || fail "expected 3 attempts after two unauthorized, got $(wc -l <"$t/args")"

# ...but it is bounded: a registry that keeps answering it runs out of retries and fails.
mkstub 999
STUB_UNAUTH=1 run && fail "a permanent unauthorized passed"
[ "$(wc -l <"$t/args")" -eq 17 ] || fail "expected 17 attempts for a permanent unauthorized, got $(wc -l <"$t/args")"

# A 4xx status (not found, forbidden) cannot heal: not retried.
mkstub 999
STUB_HTTP="404 Not Found" run && fail "a 404 passed"
[ "$(wc -l <"$t/args")" -eq 1 ] || fail "a 404 was retried: $(wc -l <"$t/args") attempts"

# BOS-4141: Docker Hub's pull rate limit (429) and a timeout this script used to miss are retried (the shared list).
for line in 'Error response from daemon: toomanyrequests: You have reached your pull rate limit.' \
  'Error response from daemon: Get "https://registry-1.docker.io/v2/": context deadline exceeded'; do
  mkstub 1
  STUB_LINE="$line" run || fail "not retried: $line: $(cat "$t/out")"
  [ "$(wc -l <"$t/args")" -eq 2 ] || fail "expected 2 attempts for: $line"
done

# A registry that always drops on the network runs out of retries and fails (it is not retried forever).
mkstub 999
run && fail "a permanent network failure passed"
grep -q "could not pull moby/buildkit:buildx-stable-1 after every retry" "$t/out" || fail "the give-up message is missing: $(tail -n 3 "$t/out")"
[ "$(wc -l <"$t/args")" -eq 17 ] || fail "expected 5+6+6 = 17 attempts, got $(wc -l <"$t/args")"

echo "pull-buildkit.test.sh: ok"
