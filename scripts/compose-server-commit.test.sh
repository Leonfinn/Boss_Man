#!/usr/bin/env bash
# BOS-3037: the single-server `server` service passes BOSSMAN_COMMIT to its build, as blue/green does, so the image knows its own
# commit and a by-hand update card judges "what runs" from the server, not from the checkout. Fails on a compose file without the arg.
# Also lists every documented single-server build command and requires each to set BOSSMAN_COMMIT.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"; repo="$here/.."
fail() { echo "FAIL: $*"; exit 1; }

# Documented single-server builds: each line that builds the plain `server` service must set the commit.
bad="$(grep -nE 'docker compose build( [a-z-]+)* server( |$)' "$repo/docs/00-first-time-install.md" "$repo/apps/site/src/guides/install-boss-man.md" "$repo/scripts/install.sh" "$repo/scripts/deploy.sh" | grep -v 'BOSSMAN_COMMIT=' || true)"
[[ -z $bad ]] || fail "a single-server build command does not set BOSSMAN_COMMIT: $bad"

if ! command -v docker >/dev/null || ! docker compose version >/dev/null; then echo "compose-server-commit.test.sh: compose render skipped (docker compose not installed)"; exit 0; fi
sha=0123456789abcdef0123456789abcdef01234567
render() { (cd "$repo" && env -u BOSSMAN_COMMIT "$@" COMPOSE_FILE=docker-compose.yml POSTGRES_PASSWORD=x docker compose config 2>&1); }
out="$(render BOSSMAN_COMMIT="$sha")" || fail "compose config failed: $out"
awk '/^  server:/{s=1;next} /^  [a-z]/{s=0} s' <<<"$out" | grep -x "        BOSSMAN_COMMIT: $sha" >/dev/null || fail "server build arg is not the commit set in the environment"
out="$(render)" || fail "compose config failed: $out"
awk '/^  server:/{s=1;next} /^  [a-z]/{s=0} s' <<<"$out" | grep -x "        BOSSMAN_COMMIT: dev" >/dev/null || fail "server build arg is not dev when unset"
echo "compose-server-commit.test.sh: ok"
