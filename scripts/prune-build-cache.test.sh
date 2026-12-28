#!/usr/bin/env bash
# Checks prune-build-cache.sh with a fake docker: the default age, a set age, off, a bad value, a failing docker
# (still exit 0), no docker at all, and that only `builder prune` is ever called.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
mkdir "$t/bin" "$t/empty"
cat >"$t/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $*" >>"$FAKE_LOG"
[[ ${FAKE_DOCKER:-ok} == ok ]] || { echo "daemon down" >&2; exit 1; }
echo "Total:  1.5GB"
FAKE
chmod +x "$t/bin/docker"
export FAKE_LOG="$t/log"
fail() { echo "FAIL: $*"; exit 1; }
run() { : >"$FAKE_LOG"; env -u BOSSMAN_BUILD_CACHE_KEEP_HOURS -u BOSSMAN_BUILD_CACHE_MAX_GB PATH="$t/bin:/usr/bin:/bin" "$@" bash "$here/prune-build-cache.sh"; }

out="$(run env)"
grep -qx 'docker builder prune --force --filter until=168h' "$FAKE_LOG" || fail "default is 7 days: $(cat "$FAKE_LOG")"
[[ $out == *"Total:  1.5GB"* ]] || fail "the total is shown: $out"
run env BOSSMAN_BUILD_CACHE_KEEP_HOURS=48 >/dev/null
grep -qx 'docker builder prune --force --filter until=48h' "$FAKE_LOG" || fail "set age used"
for v in 0 off; do
  run env BOSSMAN_BUILD_CACHE_KEEP_HOURS=$v BOSSMAN_BUILD_CACHE_MAX_GB=$v >/dev/null
  [[ ! -s $FAKE_LOG ]] || fail "$v must not call docker"
done
run env BOSSMAN_BUILD_CACHE_KEEP_HOURS='7 days' BOSSMAN_BUILD_CACHE_MAX_GB='big' >/dev/null 2>"$t/err" || fail "a bad value must not fail the caller"
[[ ! -s $FAKE_LOG ]] || fail "a bad value must not call docker"
[[ $(grep -c 'whole number' "$t/err") == 2 ]] || fail "both bad values are explained"
# BOS-3054: the size cap. Default 20 GB, after the age step; each step can be switched off alone; safe to run twice.
run env >/dev/null
[[ $(cat "$FAKE_LOG") == $'docker builder prune --force --filter until=168h\ndocker builder prune --force --keep-storage 20GB' ]] || fail "age then size, $(cat "$FAKE_LOG")"
run env BOSSMAN_BUILD_CACHE_MAX_GB=5 >/dev/null
grep -qx 'docker builder prune --force --keep-storage 5GB' "$FAKE_LOG" || fail "set cap used"
run env BOSSMAN_BUILD_CACHE_MAX_GB=off >/dev/null
[[ $(cat "$FAKE_LOG") == 'docker builder prune --force --filter until=168h' ]] || fail "size step off leaves only the age step"
run env BOSSMAN_BUILD_CACHE_KEEP_HOURS=off >/dev/null
[[ $(cat "$FAKE_LOG") == 'docker builder prune --force --keep-storage 20GB' ]] || fail "age step off leaves only the size step"
run env >/dev/null; run env >/dev/null || fail "second run must succeed"
! grep -Ev '^docker builder prune --force ' "$FAKE_LOG" || fail "only builder prune is ever called"
run env FAKE_DOCKER=fail >/dev/null 2>"$t/err" || fail "a docker failure must not fail the caller"
grep -q 'failed (ignored): daemon down' "$t/err" || fail "the failure is reported"
# No docker command at all (a PATH holding only the tools bash needs): skipped, exit 0.
env -u BOSSMAN_BUILD_CACHE_KEEP_HOURS PATH="$t/empty" "$(command -v bash)" "$here/prune-build-cache.sh" | grep 'no docker command' >/dev/null || fail "no docker is skipped"
echo "prune-build-cache: all ok"
