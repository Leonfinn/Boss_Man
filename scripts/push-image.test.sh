#!/usr/bin/env bash
# Checks push-image.sh's retry behaviour with a stub `docker` on PATH (BOS-3478). No registry is contacted.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/push-image.sh"
wf="$here/../.github/workflows/publish.yml"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

# A stub docker that fails the first $1 calls, then succeeds. Records each call's args.
# STUB_ERROR picks the failure: authzd (the real 3 Dec 2026 error), 503, denied (a real refusal) or build (a Dockerfile error).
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
echo "#1 building with \"builder\" instance using docker-container driver"
if (( count <= STUB_FAILS )); then
  case "$STUB_ERROR" in
    authzd) echo "ERROR: failed to build: failed to solve: failed to push ghcr.io/example/boss-man-netguard: denied: permission_denied: unable to connect to authzd server: twirp error internal: failed to do request: Post \"https://authzd.example.com/twirp/authorizer.Authorizer/Authorize\": circuit breaker rejected the call" >&2 ;;
    503) echo "ERROR: failed to push ghcr.io/example/boss-man-server: unexpected status from PUT request to https://ghcr.io/v2/example/boss-man-server/manifests/sha256:0: 503 Service Unavailable" >&2 ;;
    429) echo "ERROR: failed to push ghcr.io/example/boss-man-server: unexpected status from PUT request to https://ghcr.io/v2/example/boss-man-server/blobs/uploads/: 429 Too Many Requests" >&2 ;;
    deadline) echo "ERROR: failed to push ghcr.io/example/boss-man-server: failed to do request: Put \"https://ghcr.io/v2/x\": context deadline exceeded" >&2 ;;
    blob_unknown)
      echo "ERROR: failed to build: failed to solve: failed to push ghcr.io/example/boss-man-runner: errors:" >&2
      for i in $(seq 1 40); do echo "unknown: blob unknown to registry - sha256:$i" >&2; done ;;
    denied) echo "ERROR: failed to push ghcr.io/example/boss-man-server: denied: permission_denied: write_package" >&2 ;;
    build) echo "ERROR: failed to solve: process \"/bin/sh -c pnpm build\" did not complete successfully: exit code: 1" >&2 ;;
    build_eof)
      echo "#2 [2/3] RUN cat <<EOF > /tmp/x"
      echo "ERROR: failed to solve: process \"/bin/sh -c cat <<EOF > /tmp/x\" did not complete successfully: exit code: 1" >&2 ;;
    build_timeout)
      echo "#2 [2/3] RUN echo check"
      echo "#2 0.120 upstream timed out"
      echo "ERROR: failed to solve: process \"/bin/sh -c echo check\" did not complete successfully: exit code: 1" >&2 ;;
  esac
  exit 1
fi
echo "#20 pushing manifest done"
SH
  chmod +x "$t/bin/docker"
  export STUB_FAILS="$fails" STUB_COUNT="$t/count" STUB_ARGS="$t/args"
  rm -f "$t/count" "$t/args"
}

run() {
  ( PATH="$t/bin:$PATH" PUSH_IMAGE_PAUSE=0 STUB_ERROR="${STUB_ERROR:-authzd}" bash "$script" docker buildx build -f Dockerfile --output "type=image,push=true" . ) >"$t/out" 2>&1
}

# The 3 Dec 2026 error (ghcr.io's permission service tripped) is retried and the push then succeeds.
mkstub 2
run || fail "two authzd failures were not retried: $(cat "$t/out")"
grep -q "pushing manifest done" "$t/out" || fail "no success after retry: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 3 ] || fail "expected 3 attempts, got $(wc -l <"$t/args")"
grep -qF -- 'buildx build -f Dockerfile --output type=image,push=true .' "$t/args" || fail "the command's args were not passed on: $(cat "$t/args")"
grep -q "registry failed on its side (try 1/4)" "$t/out" || fail "the retry is not reported: $(cat "$t/out")"

# A registry 5xx is retried too.
mkstub 1
STUB_ERROR=503 run || fail "a 503 was not retried: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 2 ] || fail "expected 2 attempts, got $(wc -l <"$t/args")"

# BOS-4141: a 429 and a timeout, which this script used to miss, are retried (the shared list in retry-external.sh).
for err in 429 deadline; do
  mkstub 1
  STUB_ERROR="$err" run || fail "a $err was not retried: $(cat "$t/out")"
  [ "$(wc -l <"$t/args")" -eq 2 ] || fail "expected 2 attempts on $err, got $(wc -l <"$t/args")"
done

# BOS-5240: ghcr.io reported many blobs unknown during the push; it is retried even with more than the tail-30 lines.
mkstub 1
STUB_ERROR=blob_unknown run || fail "a blob unknown to registry push was not retried: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 2 ] || fail "expected 2 attempts on blob unknown, got $(wc -l <"$t/args")"

# A clean push runs once and its output still reaches the job log.
mkstub 0
run || fail "a clean push failed: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 1 ] || fail "a clean push was retried: $(wc -l <"$t/args") attempts"
grep -q "building with" "$t/out" || fail "the command's own output is not shown: $(cat "$t/out")"

# A real refusal (token without packages: write) is not retried, and docker's own error is shown.
mkstub 999
STUB_ERROR=denied run && fail "a real denied passed"
[ "$(wc -l <"$t/args")" -eq 1 ] || fail "a real denied was retried: $(wc -l <"$t/args") attempts"
grep -q "write_package" "$t/out" || fail "docker's own error is not shown: $(cat "$t/out")"
grep -q "not retrying" "$t/out" || fail "the no-retry message is missing: $(cat "$t/out")"

# A build error is not retried.
mkstub 999
STUB_ERROR=build run && fail "a build error passed"
[ "$(wc -l <"$t/args")" -eq 1 ] || fail "a build error was retried: $(wc -l <"$t/args") attempts"
# BOS-4448: a build failure whose log mentions a heredoc "<<EOF" or "timed out" fails on the first try.
for err in build_eof build_timeout; do
  mkstub 999
  STUB_ERROR="$err" run && fail "a $err build failure passed"
  [ "$(wc -l <"$t/args")" -eq 1 ] || fail "a $err build failure was retried: $(wc -l <"$t/args") attempts"
done

# A registry that keeps failing runs out of tries and fails (it is not retried forever).
mkstub 999
run && fail "a registry that always fails passed"
[ "$(wc -l <"$t/args")" -eq 4 ] || fail "expected 4 attempts, got $(wc -l <"$t/args")"
grep -q "still failed after 4 tries" "$t/out" || fail "the give-up message is missing: $(tail -n 3 "$t/out")"

# The workflow's push goes through the retry. (The $ in the patterns below is literal workflow text.)
# shellcheck disable=SC2016
grep -q '"$RUNNER_TEMP/publish-tools/scripts/push-image.sh" docker buildx build' "$wf" || fail "publish.yml pushes without scripts/push-image.sh"
[ "$(grep -c 'docker buildx build' "$wf")" -eq 1 ] || fail "publish.yml has a buildx build that does not go through scripts/push-image.sh"

# BOS-3497: the push helper comes from the workflow's own commit, not the checkout. The checkout is the commit CI passed,
# which can predate the helper (exit 127 on 3 Dec 2026). No call may run the checkout's copy, and every helper called from
# the temp folder must be on the list the "Take the publish helpers" step copies.
grep -qE '(^|[[:space:]])scripts/push-image\.sh' "$wf" && fail "publish.yml runs the checkout's scripts/push-image.sh, which an older checked-out commit lacks"
# shellcheck disable=SC2016
grep -q 'git show "$WORKFLOW_SHA:scripts/$f"' "$wf" || fail "publish.yml does not take its helpers from the workflow's own commit"
awk '
  /^  [a-zA-Z0-9_-]+:/ { job = $1; sub(/:$/, "", job) }
  /git show "\$WORKFLOW_SHA:scripts\/\$f"/ { fetched[job] = 1 }
  /^ *for f in .*; do$/ {
    line = $0; sub(/^ *for f in /, "", line); sub(/; do$/, "", line)
    n = split(line, arr, /[[:space:]]+/)
    for (i = 1; i <= n; i++) copied[job, arr[i]] = 1
  }
  /publish-tools\/scripts\/[a-z0-9-]+\.sh/ {
    rest = $0
    while (match(rest, /publish-tools\/scripts\/[a-z0-9-]+\.sh/)) {
      h = substr(rest, RSTART + 22, RLENGTH - 22)
      called[job SUBSEP h] = 1
      rest = substr(rest, RSTART + RLENGTH)
    }
  }
  END {
    for (k in called) {
      split(k, parts, SUBSEP)
      j = parts[1]; h = parts[2]
      if (!fetched[j] || !copied[j, h]) {
        printf "job %s calls publish-tools/scripts/%s without fetching/copying it\n", j, h > "/dev/stderr"
        bad = 1
      }
    }
    exit bad
  }
' "$wf" || fail "publish.yml calls a publish-tools helper that its job does not copy from WORKFLOW_SHA"

echo "push-image.test.sh: ok"
