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
  ( PATH="$t/bin:$PATH" PULL_BUILDKIT_PAUSE=0 PULL_BUILDKIT_GAP=0 STUB_REFUSE="${STUB_REFUSE:-}" bash "$script" ) >"$t/out" 2>&1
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

# A registry that always drops on the network runs out of retries and fails (it is not retried forever).
mkstub 999
run && fail "a permanent network failure passed"
grep -q "could not pull moby/buildkit:buildx-stable-1 after every retry" "$t/out" || fail "the give-up message is missing: $(tail -n 3 "$t/out")"
[ "$(wc -l <"$t/args")" -eq 17 ] || fail "expected 5+6+6 = 17 attempts, got $(wc -l <"$t/args")"

echo "pull-buildkit.test.sh: ok"
