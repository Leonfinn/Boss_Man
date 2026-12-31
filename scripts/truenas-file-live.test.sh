#!/usr/bin/env bash
# Tests that scripts/truenas-file-live.sh (BOS-4545) never touches an install that is already there: its clean-up removes the
# database and the keys. A fake docker records every command; no daemon and no network.
set -euo pipefail
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
S="$(mktemp -d)"; trap 'rm -rf "$S"' EXIT
fail() { echo "truenas-file-live.test.sh: FAIL: $*" >&2; exit 1; }
mkdir -p "$S/bin"
echo "name: ix-boss-man" > "$S/app.yml"

# FAKE_THERE: a docker listing command that answers with one id. FAKE_DOWN: one that fails. `compose config` always fails,
# so a run that gets past the refusal stops at its first step.
cat >"$S/bin/docker" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${FAKE_LOG:-/dev/null}"
case "$*" in
  "compose version") exit 0 ;;
  compose*config*) echo "fake: no config" >&2; exit 1 ;;
esac
if [ -n "${FAKE_DOWN:-}" ] && [[ "$*" == $FAKE_DOWN* ]]; then echo "fake: Cannot connect to the Docker daemon" >&2; exit 1; fi
if [ -n "${FAKE_THERE:-}" ] && [[ "$*" == $FAKE_THERE* ]]; then echo abc123; fi
exit 0
EOF
chmod +x "$S/bin/docker"

run() { : > "$S/log"; out="$(env PATH="$S/bin:$PATH" FAKE_LOG="$S/log" "$@" "$REPO_ROOT/scripts/truenas-file-live.sh" "$S/app.yml" 2>&1)" && rc=0 || rc=$?; }
touched() { grep -E '(^| )(rm|down|up|run|exec|stop|kill|prune)( |$)' "$S/log" || true; }

for there in "ps -a --filter label=com.docker.compose.project=ix-boss-man" "ps -a --filter label=com.bossman.install=ix-boss-man" \
  "volume ls --filter name=^ix-boss-man_" "volume ls --filter label=com.docker.compose.project=ix-boss-man" \
  "volume ls --filter label=com.bossman.install=ix-boss-man" "network ls --filter name=^ix-boss-man_" \
  "network ls --filter label=com.bossman.install=ix-boss-man"; do
  # The pattern is matched as a glob, so ^ and the rest are literal.
  run FAKE_THERE="$there"
  [ "$rc" = 1 ] || fail "with '$there' answering, exit $rc: $out"
  grep -q "refusing to run" <<< "$out" || fail "with '$there' answering, no refusal: $out"
  [ -z "$(touched)" ] || fail "with '$there' answering, it still ran: $(touched)"
done

for down in "ps -a" "volume ls" "network ls"; do
  run FAKE_DOWN="$down"
  [ "$rc" = 1 ] || fail "with '$down' failing, exit $rc: $out"
  grep -q "nothing was started or removed" <<< "$out" || fail "with '$down' failing, no plain line: $out"
  [ -z "$(touched)" ] || fail "with '$down' failing, it still ran: $(touched)"
done

# An empty machine is let through (and this fake stops it at the first step).
run
grep -q "refusing to run" <<< "$out" && fail "refused an empty machine: $out"
grep -q "FAIL config -q" <<< "$out" || fail "an empty machine did not reach the first step: $out"

# The live test runs the guide's own commands: a guide edit that drops one stops it before anything starts, and the run above
# (which reached the first step) shows the guide as it is has them all.
mkdir -p "$S/tree/scripts" "$S/tree/docs"
cp "$REPO_ROOT/scripts/truenas-file-live.sh" "$S/tree/scripts/"
grep -v '^docker start ix-boss-man-db-1$' "$REPO_ROOT/docs/35-install-from-images.md" > "$S/tree/docs/35-install-from-images.md"
: > "$S/log"
out="$(env PATH="$S/bin:$PATH" FAKE_LOG="$S/log" "$S/tree/scripts/truenas-file-live.sh" "$S/app.yml" 2>&1)" && rc=0 || rc=$?
[ "$rc" = 1 ] || fail "a guide with a restore step missing: exit $rc: $out"
grep -q "got 2 9 6" <<< "$out" || fail "a guide with a restore step missing, not named: $out"
[ -z "$(touched)" ] || fail "a guide with a restore step missing, it still ran: $(touched)"

echo "truenas-file-live.test.sh: ok"
