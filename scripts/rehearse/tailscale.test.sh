#!/usr/bin/env bash
# Checks that scripts/rehearse/tailscale.sh pre-pulls the tailscale image from deploy/tailscale.yml through
# scripts/pull-buildkit.sh before docker compose up, retrying transient Docker Hub errors and failing immediately on
# a refusal without needing a live Docker daemon (BOS-4215).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/../.." && pwd)"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "tailscale.test.sh: FAIL: $*" >&2; exit 1; }

# Isolated copy of the scripts and compose file so secrets/ in the real repo is never touched.
repo="$t/repo"
mkdir -p "$repo/scripts/rehearse" "$repo/deploy"
cp "$root/scripts/rehearse/tailscale.sh" "$repo/scripts/rehearse/tailscale.sh"
cp "$root/scripts/pull-buildkit.sh" "$repo/scripts/pull-buildkit.sh"
# pull-buildkit.sh asks the shared list of transient faults beside it (BOS-4141).
cp "$root/scripts/retry-external.sh" "$repo/scripts/retry-external.sh"
cp "$root/deploy/tailscale.yml" "$repo/deploy/tailscale.yml"
chmod +x "$repo/scripts/rehearse/tailscale.sh" "$repo/scripts/pull-buildkit.sh" "$repo/scripts/retry-external.sh"

want_image="$(grep -oE 'image:\s*\S*tailscale\S*' "$root/deploy/tailscale.yml" | head -1 | sed -E 's/image:\s*//')"
[ -n "$want_image" ] || fail "could not read tailscale image from deploy/tailscale.yml"

mkdir -p "$t/bin"
# No-op sleep so the rehearsal's fixed post-start waits finish instantly in this unit test.
cat >"$t/bin/sleep" <<'SH'
#!/usr/bin/env bash
exit 0
SH
chmod +x "$t/bin/sleep"

# Stub docker: records every invocation and fakes pull failures plus the minimal compose/inspect answers
# scripts/rehearse/tailscale.sh checks.
cat >"$t/bin/docker" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >>"$STUB_LOG"

case "${1:-}" in
  pull)
    count=0
    [ -f "$STUB_PULL_COUNT" ] && count="$(cat "$STUB_PULL_COUNT")"
    count=$((count + 1))
    printf '%s\n' "$count" >"$STUB_PULL_COUNT"
    if (( count <= STUB_PULL_FAILS )); then
      case "${STUB_PULL_MODE:-http500}" in
        refuse)
          echo "Error response from daemon: pull access denied for tailscale/tailscale, repository does not exist or may require 'docker login'" >&2
          ;;
        timeout)
          echo "ERROR: Error response from daemon: Head \"https://registry-1.docker.io/v2/tailscale/tailscale/manifests/v1\": Get \"https://auth.docker.io/token?scope=repository%3Atailscale%2Ftailscale%3Apull\": net/http: TLS handshake timeout" >&2
          ;;
        http500)
          echo "docker: Error response from daemon: Head \"https://registry-1.docker.io/v2/tailscale/tailscale/manifests/v1\": received unexpected HTTP status: 500 Internal Server Error" >&2
          ;;
      esac
      exit 1
    fi
    echo "Digest: sha256:stub"
    exit 0
    ;;
  compose)
    # Match the compose subcommand after -p / -f flags.
    sub=""
    skip_next=0
    shift
    for arg in "$@"; do
      if [ "$skip_next" -eq 1 ]; then skip_next=0; continue; fi
      case "$arg" in
        -p|-f) skip_next=1 ;;
        -*) ;;
        *) sub="$arg"; break ;;
      esac
    done
    case "$sub" in
      ps) echo "stub-cid" ;;
      logs) echo "NeedsLogin: https://login.tailscale.com/a/stub" ;;
      exec) echo "tailscaled.state" ;;
      config|up|restart|down) ;;
    esac
    exit 0
    ;;
  inspect)
    case "$*" in
      *RestartCount*) echo "0" ;;
      *State.Running*) echo "true" ;;
    esac
    exit 0
    ;;
  events|run)
    exit 0
    ;;
esac
exit 0
SH
chmod +x "$t/bin/docker"

run_case() {
  local fails="$1" mode="$2"
  rm -f "$t/docker.log" "$t/pull.count" "$t/out"
  (
    PATH="$t/bin:$PATH" \
    STUB_LOG="$t/docker.log" \
    STUB_PULL_COUNT="$t/pull.count" \
    STUB_PULL_FAILS="$fails" \
    STUB_PULL_MODE="$mode" \
    PULL_BUILDKIT_PAUSE=0 \
    PULL_BUILDKIT_GAP=0 \
    REHEARSE_SECONDS=0 \
    bash "$repo/scripts/rehearse/tailscale.sh"
  ) >"$t/out" 2>&1
}

# 1. Docker Hub 500s during pull are retried via scripts/pull-buildkit.sh and succeed before compose up.
run_case 2 http500 || fail "two 500s on pull failed the rehearsal: $(cat "$t/out")"
[ "$(cat "$t/pull.count")" -eq 3 ] || fail "expected 3 pull attempts after two 500s, got $(cat "$t/pull.count")"
pulls="$(grep -c -F -- "pull $want_image" "$t/docker.log")"
[ "$pulls" -eq 3 ] || fail "expected 3 pulls of '$want_image', got $pulls: $(cat "$t/docker.log")"
last_pull_line="$(grep -n -F -- "pull $want_image" "$t/docker.log" | tail -1 | cut -d: -f1)"
first_up_line="$(grep -n -E '^compose .* up ' "$t/docker.log" | head -1 | cut -d: -f1)"
[ -n "$first_up_line" ] || fail "docker compose up never ran: $(cat "$t/docker.log")"
[ "$last_pull_line" -lt "$first_up_line" ] || fail "pull (line $last_pull_line) did not finish before compose up (line $first_up_line): $(cat "$t/docker.log")"

# 2. Docker Hub auth token timeouts are also retried before compose up.
run_case 1 timeout || fail "one auth token timeout failed the rehearsal: $(cat "$t/out")"
[ "$(cat "$t/pull.count")" -eq 2 ] || fail "expected 2 pull attempts after one timeout, got $(cat "$t/pull.count")"

# 3. A non-transient refusal is not retried and aborts before docker compose up.
if run_case 999 refuse; then
  fail "a pull refusal passed: $(cat "$t/out")"
fi
[ "$(cat "$t/pull.count")" -eq 1 ] || fail "a refusal was retried: $(cat "$t/pull.count") attempts"
if grep -q -E '^compose .* up ' "$t/docker.log"; then
  fail "docker compose up ran after a failed pull: $(cat "$t/docker.log")"
fi

echo "tailscale.test.sh: ok"
