#!/usr/bin/env bash
# BOS-4985: tests the exact copyable password-reset commands from docs/35-install-from-images.md
# unchanged in clean `env -i` shells (sh and bash) against a stand-in Docker CLI, covering:
#   - fresh install (blue running)
#   - post-update (green running, blue stopped)
#   - 15-minute post-update soak (both running, newest green picked first)
#   - multi-install host (second install ignored)
#   - TrueNAS SCALE app install (ix-boss-man)
#   - no running server container (plain message, exit 1, no docker exec)
#   - non-zero docker exec exit (exit code preserved, no false "not found" message)
# Also verifies docs, website guides, and Auth.tsx all carry the exact same commands.
# shellcheck disable=SC2015,SC2317
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }

T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT

guide="docs/35-install-from-images.md"
cmd_default="$(awk '/^### Reset a forgotten owner password/{s=1;next} /^### /{s=0} s&&/^[[:space:]]*```/{f=!f;next} s&&f{sub(/^[[:space:]]+/,"");print}' "$guide")"
cmd_truenas="$(awk '/^#### TrueNAS: reset a forgotten owner password/{s=1;next} /^#### /{s=0} s&&/^[[:space:]]*```/{f=!f;next} s&&f{sub(/^[[:space:]]+/,"");print}' "$guide")"

[ "$(printf '%s\n' "$cmd_default" | grep -c .)" = 1 ] && ok "docs/35 has one default password-reset command" || { bad "docs/35 default reset command count: $(printf '%s\n' "$cmd_default" | grep -c .)"; exit 1; }
[ "$(printf '%s\n' "$cmd_truenas" | grep -c .)" = 1 ] && ok "docs/35 has one TrueNAS password-reset command" || { bad "docs/35 TrueNAS reset command count: $(printf '%s\n' "$cmd_truenas" | grep -c .)"; exit 1; }

# Verify all website guides and Auth.tsx carry the exact same commands.
for f in apps/site/src/guides/_shared/install/forgot-password.md apps/site/src/guides/troubleshooting.md apps/web/src/pages/Auth.tsx; do
  grep -qF -- "$cmd_default" "$f" && ok "$f matches docs/35 default reset command" || bad "$f drifted from docs/35 default reset command"
done
for f in apps/site/src/guides/install-on-truenas.md apps/site/src/guides/troubleshooting.md apps/web/src/pages/Auth.tsx; do
  grep -qF -- "$cmd_truenas" "$f" && ok "$f matches docs/35 TrueNAS reset command" || bad "$f drifted from docs/35 TrueNAS reset command"
done

# Stand-in docker binary: reads container list from FAKE_DOCKER_CONTAINERS (format: id|install|colour|state)
# and logs every `docker exec` invocation to FAKE_DOCKER_LOG.
mkdir -p "$T/bin"
cat > "$T/bin/docker" <<'STUB'
#!/bin/sh
set -eu
if [ "${1:-}" = "ps" ]; then
  shift
  want_install=""
  want_colour=0
  quiet=0
  while [ $# -gt 0 ]; do
    case "$1" in
      -q) quiet=1 ;;
      --filter)
        shift
        case "${1:-}" in
          label=com.bossman.install=*) want_install="${1#label=com.bossman.install=}" ;;
          label=com.bossman.colour) want_colour=1 ;;
          label=com.bossman.colour=*) want_colour=1 ;;
        esac
        ;;
    esac
    shift
  done
  [ "$quiet" = 1 ] || exit 99
  [ -f "${FAKE_DOCKER_CONTAINERS:-}" ] || exit 0
  while IFS='|' read -r cid inst col state; do
    [ -n "$cid" ] || continue
    [ "$state" = "running" ] || continue
    [ -z "$want_install" ] || [ "$inst" = "$want_install" ] || continue
    if [ "$want_colour" = 1 ] && [ -z "$col" ]; then continue; fi
    printf '%s\n' "$cid"
  done < "$FAKE_DOCKER_CONTAINERS"
  exit 0
fi
if [ "${1:-}" = "exec" ]; then
  shift
  printf '%s\n' "$*" >> "$FAKE_DOCKER_LOG"
  if [ -n "${FAKE_EXEC_OUT:-}" ]; then printf '%s\n' "$FAKE_EXEC_OUT"; fi
  exit "${FAKE_EXEC_RC:-0}"
fi
printf 'unexpected docker call: %s\n' "$*" >&2
exit 98
STUB
chmod +x "$T/bin/docker"

run_case() {
  local shell_bin="$1" cmd="$2" containers="$3" exec_rc="$4" exec_out="$5"
  printf '%s\n' "$containers" > "$T/containers"
  : > "$T/exec.log"
  local out rc=0
  out="$(env -i PATH="$T/bin:/usr/bin:/bin" FAKE_DOCKER_CONTAINERS="$T/containers" FAKE_DOCKER_LOG="$T/exec.log" FAKE_EXEC_RC="$exec_rc" FAKE_EXEC_OUT="$exec_out" "$shell_bin" -c "$cmd" 2>&1)" || rc=$?
  LAST_RC="$rc"
  LAST_OUT="$out"
  LAST_LOG="$(cat "$T/exec.log")"
}

# 1. Fresh install (blue running) — tested in both sh and bash.
for shbin in sh bash; do
  run_case "$shbin" "$cmd_default" \
    "cid-blue-1|boss-man|blue|running
cid-db-1|boss-man||running
cid-updater-1|boss-man||running" 0 'Password updated for owner "alex".'
  if [ "$LAST_RC" = 0 ] && [ "$LAST_LOG" = "-it cid-blue-1 node dist/reset-password.js" ]; then
    ok "fresh install ($shbin): selects running blue server container"
  else
    bad "fresh install ($shbin): rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
  fi
done

# 2. Post-update (green running, blue stopped as standby).
run_case sh "$cmd_default" \
  "cid-green-2|boss-man|green|running
cid-blue-1|boss-man|blue|exited
cid-db-1|boss-man||running" 0 'Password updated for owner "alex".'
if [ "$LAST_RC" = 0 ] && [ "$LAST_LOG" = "-it cid-green-2 node dist/reset-password.js" ]; then
  ok "post-update: selects running green standby container automatically"
else
  bad "post-update: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# 3. 15-minute post-update soak (both running; docker ps lists newest first -> green).
run_case sh "$cmd_default" \
  "cid-green-2|boss-man|green|running
cid-blue-1|boss-man|blue|running" 0 'Password updated for owner "alex".'
if [ "$LAST_RC" = 0 ] && [ "$LAST_LOG" = "-it cid-green-2 node dist/reset-password.js" ]; then
  ok "during soak: selects newest live server container (green)"
else
  bad "during soak: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# 4. Multi-install host: ignores other project (acme).
run_case sh "$cmd_default" \
  "cid-acme-blue|acme|blue|running
cid-bm-green|boss-man|green|running" 0 'Password updated for owner "alex".'
if [ "$LAST_RC" = 0 ] && [ "$LAST_LOG" = "-it cid-bm-green node dist/reset-password.js" ]; then
  ok "multi-install host: ignores acme and selects boss-man server"
else
  bad "multi-install host: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# 5. TrueNAS SCALE app install (ix-boss-man).
run_case sh "$cmd_truenas" \
  "cid-bm-blue|boss-man|blue|running
cid-ix-green|ix-boss-man|green|running" 0 'Password updated for owner "alex".'
if [ "$LAST_RC" = 0 ] && [ "$LAST_LOG" = "-it cid-ix-green node dist/reset-password.js" ]; then
  ok "TrueNAS command: selects ix-boss-man server container"
else
  bad "TrueNAS command: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# 6. No running server container (only stopped server + running db).
run_case sh "$cmd_default" \
  "cid-blue-1|boss-man|blue|exited
cid-db-1|boss-man||running" 0 ""
if [ "$LAST_RC" -ne 0 ] && [ -z "$LAST_LOG" ] && printf '%s' "$LAST_OUT" | grep -qF "No running Boss Man server container was found. Start Boss Man first."; then
  ok "no running server: prints plain error, runs no docker exec, exits non-zero ($LAST_RC)"
else
  bad "no running server: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# 7. docker exec fails (e.g. cancelled / mismatched passwords): exit code preserved, no false "not found" message.
run_case sh "$cmd_default" \
  "cid-blue-1|boss-man|blue|running" 1 "The two passwords do not match. Password was not changed."
if [ "$LAST_RC" = 1 ] && [ "$LAST_LOG" = "-it cid-blue-1 node dist/reset-password.js" ] && ! printf '%s' "$LAST_OUT" | grep -qF "No running Boss Man server container was found"; then
  ok "docker exec failure: preserves exit code 1 with no false not-found message"
else
  bad "docker exec failure: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

exit "$fail"
