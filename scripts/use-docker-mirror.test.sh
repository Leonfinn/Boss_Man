#!/usr/bin/env bash
# Checks use-docker-mirror.sh with a stub `docker` and a fake restart command on PATH (BOS-4344). No daemon, no network,
# no sudo: the stub `docker info` reports the mirrors from the config file once the fake restart has run.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
script="$here/use-docker-mirror.sh"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
fail() { echo "FAIL: $*"; exit 1; }
mkdir -p "$t/bin"

# `docker info --format ...` prints the mirrors the config file held at the last restart; plain `docker info` answers.
cat >"$t/bin/docker" <<'SH'
#!/usr/bin/env bash
[[ "$1" == info ]] || exit 1
if [[ "${STUB_NEVER_MIRROR:-}" == 1 || ! -f "$STUB_RESTARTED" ]]; then
  [[ "${2:-}" == --format ]] && echo null
  exit 0
fi
[[ "${2:-}" == --format ]] && jq -c '[.["registry-mirrors"][]? | . + "/"]' "$STUB_CONF"
exit 0
SH
cat >"$t/bin/fake-restart" <<'SH'
#!/usr/bin/env bash
echo x >>"$STUB_RESTARTED"
SH
chmod +x "$t/bin/docker" "$t/bin/fake-restart"

export STUB_CONF="$t/daemon.json" STUB_RESTARTED="$t/restarted"
run() {
  ( PATH="$t/bin:$PATH" DOCKER_DAEMON_JSON="$STUB_CONF" DOCKER_MIRROR_SUDO="" DOCKER_MIRROR_RESTART="$t/bin/fake-restart" \
      DOCKER_MIRROR_WAIT=3 STUB_NEVER_MIRROR="${STUB_NEVER_MIRROR:-}" bash "$script" ) >"$t/out" 2>&1
}

# A fresh machine (no config file): the mirror is written, the daemon restarted once, and the run says so.
rm -f "$STUB_CONF" "$STUB_RESTARTED"
run || fail "fresh machine failed: $(cat "$t/out")"
[[ "$(jq -c '."registry-mirrors"' "$STUB_CONF")" == '["https://mirror.gcr.io"]' ]] || fail "wrong config: $(cat "$STUB_CONF")"
[[ "$(wc -l <"$STUB_RESTARTED")" -eq 1 ]] || fail "expected one restart"
grep -q "now pulls through https://mirror.gcr.io" "$t/out" || fail "no success line: $(cat "$t/out")"

# A second run is a no-op: no write, no restart.
before="$(cat "$STUB_CONF")"
run || fail "second run failed: $(cat "$t/out")"
[[ "$(wc -l <"$STUB_RESTARTED")" -eq 1 ]] || fail "second run restarted the daemon again"
[[ "$(cat "$STUB_CONF")" == "$before" ]] || fail "second run rewrote the config"
grep -q "already pulls through" "$t/out" || fail "no already-set line: $(cat "$t/out")"

# Existing settings are kept, and an existing mirror stays after ours.
printf '%s\n' '{"log-driver":"local","registry-mirrors":["https://other.example.com"]}' >"$STUB_CONF"
rm -f "$STUB_RESTARTED"
run || fail "existing config failed: $(cat "$t/out")"
[[ "$(jq -r '."log-driver"' "$STUB_CONF")" == local ]] || fail "lost the log-driver setting: $(cat "$STUB_CONF")"
[[ "$(jq -c '."registry-mirrors"' "$STUB_CONF")" == '["https://mirror.gcr.io","https://other.example.com"]' ]] || fail "wrong mirrors: $(cat "$STUB_CONF")"

# A config that is not JSON is left alone and the run fails.
printf '%s\n' 'not json' >"$STUB_CONF"
rm -f "$STUB_RESTARTED"
if run; then fail "a broken config passed"; fi
[[ "$(cat "$STUB_CONF")" == "not json" ]] || fail "a broken config was rewritten"
[[ ! -f "$STUB_RESTARTED" ]] || fail "the daemon was restarted over a broken config"

# A daemon that still does not list the mirror after the restart fails the run, so the job does not carry on unprotected.
rm -f "$STUB_CONF" "$STUB_RESTARTED"
if STUB_NEVER_MIRROR=1 run; then fail "a daemon without the mirror passed"; fi
grep -q "does not list https://mirror.gcr.io" "$t/out" || fail "no failure message: $(cat "$t/out")"

# The config is read with the same privilege it is written with (BOS-4350): a stand-in for sudo records what it was asked
# to run, and `cat` of the config must be among those commands (a root-only file is otherwise read as empty and rewritten).
cat >"$t/bin/fake-sudo" <<'SH'
#!/usr/bin/env bash
printf '%s\n' "$*" >>"$STUB_SUDO_LOG"
exec "$@"
SH
chmod +x "$t/bin/fake-sudo"
export STUB_SUDO_LOG="$t/sudo.log"
printf '%s\n' '{"log-driver":"local"}' >"$STUB_CONF"
rm -f "$STUB_RESTARTED" "$STUB_SUDO_LOG"
( PATH="$t/bin:$PATH" DOCKER_DAEMON_JSON="$STUB_CONF" DOCKER_MIRROR_SUDO="$t/bin/fake-sudo" DOCKER_MIRROR_RESTART="$t/bin/fake-restart" \
    DOCKER_MIRROR_WAIT=3 bash "$script" ) >"$t/out" 2>&1 || fail "privileged run failed: $(cat "$t/out")"
grep -qxF "cat $STUB_CONF" "$STUB_SUDO_LOG" || fail "the config was not read through the privilege command: $(cat "$STUB_SUDO_LOG")"
grep -qxF "tee $STUB_CONF" "$STUB_SUDO_LOG" || fail "the config was not written through the privilege command: $(cat "$STUB_SUDO_LOG")"
[[ "$(jq -r '."log-driver"' "$STUB_CONF")" == local ]] || fail "lost the log-driver setting on a privileged run: $(cat "$STUB_CONF")"

echo "use-docker-mirror.test.sh: ok"
