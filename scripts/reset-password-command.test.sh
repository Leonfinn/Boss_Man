#!/usr/bin/env bash
# BOS-4985: tests the exact copyable password-reset commands from docs/35-install-from-images.md
# and docs/00-first-time-install.md unchanged in clean `env -i` shells (sh and bash) against a
# stand-in Docker CLI, covering:
#   Image installs (docs/35-install-from-images.md):
#     - fresh install (blue running)
#     - post-update (green running, blue stopped)
#     - 15-minute post-update soak (both running, newest green picked first)
#     - multi-install host (second install ignored)
#     - TrueNAS SCALE app install (ix-boss-man)
#     - no running server container (plain message, exit 1, no docker exec)
#     - non-zero docker exec exit (exit code preserved, no false "not found" message)
#   Build-from-source installs (docs/00-first-time-install.md):
#     - verifies real `docker compose config --services` on single-server and blue/green overlays
#     - fails if the guide command names a service absent from the blue/green overlay (e.g. `server`)
#     - single-server (`server` running)
#     - blue/green (`server-blue` running; `server-green` running)
#     - blue/green first-update soak (`server-blue` old without tool, `server-green` new with tool -> picks `server-green`, even when `exec -T` reads stdin eagerly)
#     - blue/green older build (no colour has tool -> falls back to running colour so `Cannot find module` is shown)
#     - no running server container / non-zero docker compose exec exit
#   Also verifies docs, website guides, and Auth.tsx carry the exact same commands,
#   and verifies `extract_cookie` in scripts/install-images.test.sh works under mawk and awk.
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

guide_src="docs/00-first-time-install.md"
cmd_source="$(awk '/^\*\*If you forget the owner password later:\*\*/{s=1;next} s&&/^[[:space:]]*```/{f=!f; if(!f) exit; next} s&&f{sub(/^[[:space:]]+/,"");print}' "$guide_src")"

[ "$(printf '%s\n' "$cmd_default" | grep -c .)" = 1 ] && ok "docs/35 has one default password-reset command" || { bad "docs/35 default reset command count: $(printf '%s\n' "$cmd_default" | grep -c .)"; exit 1; }
[ "$(printf '%s\n' "$cmd_truenas" | grep -c .)" = 1 ] && ok "docs/35 has one TrueNAS password-reset command" || { bad "docs/35 TrueNAS reset command count: $(printf '%s\n' "$cmd_truenas" | grep -c .)"; exit 1; }
[ "$(printf '%s\n' "$cmd_source" | grep -c .)" = 1 ] && ok "docs/00 has one build-from-source password-reset command" || { bad "docs/00 source reset command count: $(printf '%s\n' "$cmd_source" | grep -c .)"; exit 1; }

# Verify all website guides and Auth.tsx carry the exact same commands.
for f in apps/site/src/guides/_shared/install/forgot-password.md apps/site/src/guides/troubleshooting.md apps/web/src/pages/Auth.tsx; do
  grep -qF -- "$cmd_default" "$f" && ok "$f matches docs/35 default reset command" || bad "$f drifted from docs/35 default reset command"
done
for f in apps/site/src/guides/install-on-truenas.md apps/site/src/guides/troubleshooting.md apps/web/src/pages/Auth.tsx; do
  grep -qF -- "$cmd_truenas" "$f" && ok "$f matches docs/35 TrueNAS reset command" || bad "$f drifted from docs/35 TrueNAS reset command"
done
for f in apps/site/src/guides/install-boss-man.md apps/site/src/guides/troubleshooting.md apps/web/src/pages/Auth.tsx; do
  grep -qF -- "$cmd_source" "$f" && ok "$f matches docs/00 build-from-source reset command" || bad "$f drifted from docs/00 build-from-source reset command"
done

# Verify real compose layouts (single-server vs blue/green overlay): the guide command must not hardcode `server`,
# which deploy/truenas-bluegreen.yml parks behind a profile.
single_svcs="$(POSTGRES_PASSWORD=example docker compose -f docker-compose.yml config --services 2>"$T/single.err")" \
  && grep -qx 'server' <<<"$single_svcs" \
  && ok "real docker compose config (single-server) declares service 'server'" \
  || { bad "single-server compose services unexpected: $single_svcs ($(cat "$T/single.err"))"; exit 1; }

bg_svcs="$(POSTGRES_PASSWORD=example BOSSMAN_DATA=/tmp/example BOSSMAN_DEPLOYER=/tmp/example docker compose -f docker-compose.yml -f deploy/truenas.yml -f deploy/truenas-bluegreen.yml config --services 2>"$T/bg.err")" \
  && ! grep -qx 'server' <<<"$bg_svcs" \
  && grep -qx 'server-blue' <<<"$bg_svcs" \
  && grep -qx 'server-green' <<<"$bg_svcs" \
  && ok "real docker compose config (blue/green) parks 'server' and exposes server-blue and server-green" \
  || { bad "blue/green compose services unexpected: $bg_svcs ($(cat "$T/bg.err"))"; exit 1; }

if grep -Eq 'docker compose exec[[:space:]]+(-[A-Za-z]+[[:space:]]+)*server([[:space:]]|$)' <<<"$cmd_source"; then
  bad "build-from-source reset command hardcodes service 'server', which does not exist in blue/green overlay"
else
  ok "build-from-source reset command does not hardcode service 'server'"
fi

# Stand-in docker binary:
#   - `docker ps` / `docker exec`: reads FAKE_DOCKER_CONTAINERS (format: id|install|colour|state)
#   - `docker compose ps --services --status running`: reads FAKE_COMPOSE_RUNNING (one service per line)
#   - `docker compose exec [-T] <svc> ...`: rejects any service not in FAKE_COMPOSE_DECLARED (real config --services)
#     and not in FAKE_COMPOSE_RUNNING; for `exec -T <svc> test -f dist/reset-password.js`, consumes stdin eagerly
#     (catching any missing `</dev/null` pipe-draining bug) and succeeds only if <svc> is in FAKE_COMPOSE_HAS_TOOL.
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
if [ "${1:-}" = "compose" ]; then
  shift
  case "${1:-}" in
    ps)
      shift
      want_services=0
      want_running=0
      while [ $# -gt 0 ]; do
        case "$1" in
          --services) want_services=1 ;;
          --status) shift; [ "${1:-}" = "running" ] && want_running=1 ;;
        esac
        shift
      done
      [ "$want_services" = 1 ] && [ "$want_running" = 1 ] || exit 97
      [ -f "${FAKE_COMPOSE_RUNNING:-}" ] || exit 0
      cat "$FAKE_COMPOSE_RUNNING"
      exit 0
      ;;
    exec)
      shift
      no_tty=0
      while [ $# -gt 0 ]; do
        case "$1" in
          -T|--no-tty) no_tty=1; shift ;;
          -*) shift ;;
          *) break ;;
        esac
      done
      svc="${1:-}"; shift || true
      if [ -f "${FAKE_COMPOSE_DECLARED:-}" ] && ! grep -qxF "$svc" "$FAKE_COMPOSE_DECLARED"; then
        printf 'no such service: %s\n' "$svc" >&2
        exit 1
      fi
      if [ -f "${FAKE_COMPOSE_RUNNING:-}" ] && ! grep -qxF "$svc" "$FAKE_COMPOSE_RUNNING"; then
        printf 'service "%s" is not running\n' "$svc" >&2
        exit 1
      fi
      if [ "$no_tty" = 1 ] && [ "${1:-}" = "test" ] && [ "${2:-}" = "-f" ] && [ "${3:-}" = "dist/reset-password.js" ]; then
        # Simulate real `docker compose exec -T` eagerly reading its stdin; fails the soak test if `</dev/null` is missing.
        cat >/dev/null
        if [ -f "${FAKE_COMPOSE_HAS_TOOL:-}" ] && grep -qxF "$svc" "$FAKE_COMPOSE_HAS_TOOL"; then
          exit 0
        fi
        exit 1
      fi
      printf 'compose exec %s %s\n' "$svc" "$*" >> "$FAKE_DOCKER_LOG"
      if [ -n "${FAKE_EXEC_OUT:-}" ]; then printf '%s\n' "$FAKE_EXEC_OUT"; fi
      exit "${FAKE_EXEC_RC:-0}"
      ;;
  esac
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

run_compose_case() {
  local shell_bin="$1" cmd="$2" declared="$3" running="$4" has_tool="$5" exec_rc="$6" exec_out="$7"
  printf '%s\n' "$declared" > "$T/declared"
  printf '%s\n' "$running" > "$T/running"
  printf '%s\n' "$has_tool" > "$T/has_tool"
  : > "$T/exec.log"
  local out rc=0
  out="$(env -i PATH="$T/bin:/usr/bin:/bin" FAKE_COMPOSE_DECLARED="$T/declared" FAKE_COMPOSE_RUNNING="$T/running" FAKE_COMPOSE_HAS_TOOL="$T/has_tool" FAKE_DOCKER_LOG="$T/exec.log" FAKE_EXEC_RC="$exec_rc" FAKE_EXEC_OUT="$exec_out" "$shell_bin" -c "$cmd" 2>&1)" || rc=$?
  LAST_RC="$rc"
  LAST_OUT="$out"
  LAST_LOG="$(cat "$T/exec.log")"
}

# --- Image install cases (docs/35) ---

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
if [ "$LAST_RC" -ne 0 ] && [ -z "$LAST_LOG" ] && grep -qF "No running Boss Man server was found. If a line above says permission denied, type sudo -i and run this again. If not, check that Boss Man is started and that this is the machine it runs on." <<<"$LAST_OUT"; then
  ok "no running server: prints plain error, runs no docker exec, exits non-zero ($LAST_RC)"
else
  bad "no running server: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# 7. docker exec fails (e.g. cancelled / mismatched passwords): exit code preserved, no false "not found" message.
run_case sh "$cmd_default" \
  "cid-blue-1|boss-man|blue|running" 1 "The two passwords do not match. Password was not changed."
if [ "$LAST_RC" = 1 ] && [ "$LAST_LOG" = "-it cid-blue-1 node dist/reset-password.js" ] && ! grep -qF "No running Boss Man server was found" <<<"$LAST_OUT"; then
  ok "docker exec failure: preserves exit code 1 with no false not-found message"
else
  bad "docker exec failure: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# --- Build-from-source install cases (docs/00, single-server and blue/green) ---

# 8. Single-server build-from-source (`server` running) — tested in both sh and bash.
for shbin in sh bash; do
  run_compose_case "$shbin" "$cmd_source" "$single_svcs" \
    "db
backup
server" "server" 0 'Password updated for owner "alex".'
  if [ "$LAST_RC" = 0 ] && [ "$LAST_LOG" = "compose exec server node dist/reset-password.js" ]; then
    ok "build-from-source single-server ($shbin): selects server"
  else
    bad "build-from-source single-server ($shbin): rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
  fi
done

# 9. Blue/green build-from-source (`server-blue` running, `server-green` stopped).
for shbin in sh bash; do
  run_compose_case "$shbin" "$cmd_source" "$bg_svcs" \
    "db
backup
proxy
server-blue" "server-blue" 0 'Password updated for owner "alex".'
  if [ "$LAST_RC" = 0 ] && [ "$LAST_LOG" = "compose exec server-blue node dist/reset-password.js" ]; then
    ok "build-from-source blue/green ($shbin): selects server-blue"
  else
    bad "build-from-source blue/green ($shbin): rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
  fi
done

# 10. Blue/green build-from-source (`server-green` running, `server-blue` stopped).
run_compose_case sh "$cmd_source" "$bg_svcs" \
  "db
backup
proxy
server-green" "server-green" 0 'Password updated for owner "alex".'
if [ "$LAST_RC" = 0 ] && [ "$LAST_LOG" = "compose exec server-green node dist/reset-password.js" ]; then
  ok "build-from-source blue/green: selects server-green after swap"
else
  bad "build-from-source blue/green (green): rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# 11. Blue/green first-update soak: `server-blue` (old, no tool) listed first, `server-green` (new, has tool) listed second.
# The stub also reads stdin eagerly on `exec -T`, proving `</dev/null` keeps `server-green` from being drained off the pipe.
run_compose_case sh "$cmd_source" "$bg_svcs" \
  "db
backup
proxy
server-blue
server-green" "server-green" 0 'Password updated for owner "alex".'
if [ "$LAST_RC" = 0 ] && [ "$LAST_LOG" = "compose exec server-green node dist/reset-password.js" ]; then
  ok "build-from-source blue/green soak: skips old server-blue and picks new server-green with tool"
else
  bad "build-from-source blue/green soak: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# 12. Blue/green older build (neither colour has tool): falls back to running colour so user sees Cannot find module.
run_compose_case sh "$cmd_source" "$bg_svcs" \
  "db
backup
proxy
server-blue" "" 1 "Error: Cannot find module '/app/apps/server/dist/reset-password.js'"
if [ "$LAST_RC" = 1 ] && [ "$LAST_LOG" = "compose exec server-blue node dist/reset-password.js" ] && grep -qF "Cannot find module" <<<"$LAST_OUT"; then
  ok "build-from-source blue/green older build: runs against live colour so Cannot find module is reported"
else
  bad "build-from-source blue/green older build: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# 13. Build-from-source with no running server container (only db and proxy running).
run_compose_case sh "$cmd_source" "$bg_svcs" \
  "db
proxy" "" 0 ""
if [ "$LAST_RC" -ne 0 ] && [ -z "$LAST_LOG" ] && grep -qF "No running Boss Man server was found. Run this in the folder that holds the Boss Man code." <<<"$LAST_OUT"; then
  ok "build-from-source no running server: prints plain error, runs no exec, exits non-zero ($LAST_RC)"
else
  bad "build-from-source no running server: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# 14. Build-from-source exec failure: preserves exit code 1 with no false "not found" message.
run_compose_case sh "$cmd_source" "$bg_svcs" \
  "db
proxy
server-green" "server-green" 1 "The two passwords do not match. Password was not changed."
if [ "$LAST_RC" = 1 ] && [ "$LAST_LOG" = "compose exec server-green node dist/reset-password.js" ] && ! grep -qF "No running Boss Man server was found" <<<"$LAST_OUT"; then
  ok "build-from-source exec failure: preserves exit code 1 with no false not-found message"
else
  bad "build-from-source exec failure: rc=$LAST_RC log='$LAST_LOG' out='$LAST_OUT'"
fi

# --- Cookie extractor portability in scripts/install-images.test.sh (Rod/Freddy/Dougal) ---
printf 'HTTP/1.1 201 Created\r\nSet-Cookie: bm_session=tok_abc123; Path=/; HttpOnly\r\n\r\n' > "$T/cookie.hdr"
cookie_fn="$(grep -m 1 'extract_cookie()' scripts/install-images.test.sh)"
[ -n "$cookie_fn" ] || { bad "extract_cookie() not found in scripts/install-images.test.sh"; exit 1; }
for awk_bin in awk mawk gawk; do
  command -v "$awk_bin" >/dev/null || continue
  mkdir -p "$T/awk-$awk_bin"
  ln -sf "$(command -v "$awk_bin")" "$T/awk-$awk_bin/awk"
  got="$(PATH="$T/awk-$awk_bin:$PATH" bash -c "$cookie_fn; extract_cookie \"\$1\"" _ "$T/cookie.hdr")"
  if [ "$got" = "tok_abc123" ]; then
    ok "install-images.test.sh extract_cookie works under $awk_bin"
  else
    bad "install-images.test.sh extract_cookie under $awk_bin returned '$got' (expected tok_abc123)"
  fi
done

exit "$fail"
