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
  echo "Error response from daemon: Get \"https://ghcr.io/token\": EOF" >&2
  exit 1
fi
echo "Login Succeeded"
SH
  chmod +x "$t/bin/docker"
  export STUB_FAILS="$fails" STUB_COUNT="$t/count" STUB_ARGS="$t/args" STUB_PW="$t/pw"
  rm -f "$t/count" "$t/args" "$t/pw"
}

run() { # <registry> <expected shellcode>
  ( PATH="$t/bin:$PATH" DOCKER_LOGIN_DELAY=0 DOCKER_LOGIN_PAUSE=0 DOCKER_LOGIN_REGISTRY="$1" \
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

# Missing username or password is refused up front, without calling docker.
mkstub 0
( PATH="$t/bin:$PATH" DOCKER_LOGIN_DELAY=0 DOCKER_LOGIN_PAUSE=0 DOCKER_LOGIN_REGISTRY=ghcr.io \
    DOCKER_LOGIN_USERNAME='' DOCKER_LOGIN_PASSWORD=x bash "$script" ) >"$t/out" 2>&1 && fail "an empty username passed"
[ -f "$t/count" ] && fail "docker was called with no username"

echo "docker-login.test.sh: ok"
