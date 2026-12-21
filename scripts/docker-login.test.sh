#!/usr/bin/env bash
# Checks docker-login.sh's retry behaviour with a stub `docker` on PATH (BOS-3366). No registry is contacted.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/docker-login.sh"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "FAIL: $*"; exit 1; }

# A stub docker that fails the first $1 logins, then succeeds. Records each call's args and the stdin password.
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
cat >"$STUB_PW"
if (( count <= STUB_FAILS )); then
  case "${STUB_ERROR:-eof}" in
    eof) echo "Error response from daemon: Get \"https://ghcr.io/token\": EOF" >&2 ;;
    429) echo "Error response from daemon: Get \"https://ghcr.io/v2/\": toomanyrequests: retry-after: 1s" >&2 ;;
    hub-bad) echo "Error response from daemon: Get \"https://registry-1.docker.io/v2/\": unauthorized: incorrect username or password" >&2 ;;
    ghcr-denied) echo "Error response from daemon: Get \"https://ghcr.io/v2/\": denied: denied" >&2 ;;
  esac
  exit 1
fi
echo "Login Succeeded"
SH
  chmod +x "$t/bin/docker"
  export STUB_FAILS="$fails" STUB_COUNT="$t/count" STUB_ARGS="$t/args" STUB_PW="$t/pw"
  rm -f "$t/count" "$t/args" "$t/pw"
}

run() { # <registry> <expected shellcode>
  ( PATH="$t/bin:$PATH" DOCKER_LOGIN_DELAY=0 DOCKER_LOGIN_PAUSE=0 DOCKER_LOGIN_REGISTRY="$1" STUB_ERROR="${STUB_ERROR:-eof}" \
      DOCKER_LOGIN_USERNAME=octocat DOCKER_LOGIN_PASSWORD='s3cr3t' bash "$script" ) >"$t/out" 2>&1
}

# A transient failure is retried and the run succeeds, and the token goes over stdin (shown as args, never as the password).
mkstub 2
run ghcr.io || fail "two transient failures were not retried: $(cat "$t/out")"
grep -q "Login Succeeded" "$t/out" || fail "no success after retry: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 3 ] || fail "expected 3 login attempts, got $(wc -l <"$t/args")"
grep -q -- "login ghcr.io --username octocat --password-stdin" "$t/args" || fail "wrong docker args: $(cat "$t/args")"
grep -q "s3cr3t" "$t/args" && fail "the token appeared on the command line"
[ "$(cat "$t/pw")" = "s3cr3t" ] || fail "the token was not written to stdin"

# A single success needs no retry.
mkstub 0
run ghcr.io || fail "a clean login failed: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 1 ] || fail "expected 1 attempt, got $(wc -l <"$t/args")"

# An empty registry logs in to Docker Hub's default index (no registry argument).
mkstub 0
run '' || fail "a Docker Hub login failed: $(cat "$t/out")"
grep -q "^login --username octocat" "$t/args" || fail "Docker Hub login has a registry argument: $(cat "$t/args")"

# A registry that always refuses runs out of retries and fails (it is not retried forever).
mkstub 999
run ghcr.io && fail "a permanent failure passed"
grep -q "could not log in to ghcr.io after every retry" "$t/out" || fail "the give-up message is missing: $(tail -n 3 "$t/out")"
[ "$(wc -l <"$t/args")" -eq 17 ] || fail "expected 5+6+6 = 17 attempts, got $(wc -l <"$t/args")"

# BOS-4141: a registry 429 is retried too.
mkstub 1
STUB_ERROR=429 run ghcr.io || fail "a 429 was not retried: $(cat "$t/out")"
[ "$(wc -l <"$t/args")" -eq 2 ] || fail "expected 2 attempts after a 429, got $(wc -l <"$t/args")"

# BOS-4141: a real refusal (bad credentials, a token without access) fails on the first try with docker's own error.
for err in hub-bad ghcr-denied; do
  mkstub 999
  STUB_ERROR="$err" run ghcr.io && fail "a refused login ($err) passed"
  [ "$(wc -l <"$t/args")" -eq 1 ] || fail "a refused login ($err) was retried: $(wc -l <"$t/args") attempts"
  grep -q "was refused, not a transient fault; not retrying" "$t/out" || fail "the no-retry line is missing for $err: $(cat "$t/out")"
  grep -qE "incorrect username or password|denied: denied" "$t/out" || fail "docker's own error is not shown for $err: $(cat "$t/out")"
  grep -q "s3cr3t" "$t/out" && fail "the token was printed on a refusal"
done

# Missing username or password is refused up front, without calling docker.
mkstub 0
( PATH="$t/bin:$PATH" DOCKER_LOGIN_DELAY=0 DOCKER_LOGIN_PAUSE=0 DOCKER_LOGIN_REGISTRY=ghcr.io \
    DOCKER_LOGIN_USERNAME='' DOCKER_LOGIN_PASSWORD=x bash "$script" ) >"$t/out" 2>&1 && fail "an empty username passed"
[ -f "$t/count" ] && fail "docker was called with no username"

# The token never reaches the log, on success or after every retry failed (BOS-3412).
mkstub 2
run ghcr.io || fail "retry run failed: $(cat "$t/out")"
grep -q "s3cr3t" "$t/out" && fail "the token was printed on a successful retry"
mkstub 999
run ghcr.io && fail "a permanent failure passed"
grep -q "s3cr3t" "$t/out" && fail "the token was printed after every retry failed"

# Every workflow logs in through this script, so a registry EOF is retried everywhere and the copies can't drift
# (BOS-3412: release.yml and install-test.yml still used docker/login-action, which tries once). Comment lines are skipped.
wf="$here/../.github/workflows"
[ -d "$wf" ] || fail "no workflows folder at $wf"
bare="$(grep -nE '^[^#]*(docker/login-action|docker login)' "$wf"/*.yml || true)"
[ -z "$bare" ] || fail "a workflow logs in to a registry without scripts/docker-login.sh (no retry): $bare"
for f in release.yml install-test.yml; do
  grep -q 'run: scripts/docker-login.sh$' "$wf/$f" || fail "$f does not log in through scripts/docker-login.sh"
done
# publish.yml: through the copy taken from the workflow's own commit (BOS-3497, BOS-4141); main's older file, which still
# runs the checkout's copy, is accepted too (BOS-2300: before-review CI runs this test against main's workflow files).
grep -qE "run: (scripts/docker-login.sh|'\"\\\$RUNNER_TEMP/publish-tools/scripts/docker-login.sh\"')$" "$wf/publish.yml" \
  || fail "publish.yml does not log in through docker-login.sh"

echo "docker-login.test.sh: ok"
