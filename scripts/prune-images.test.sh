#!/usr/bin/env bash
# Checks prune-images.sh with a fake docker: the default age, a set age, off, a bad value, a failing docker (still exit 0),
# no docker at all, and that the only docker call is `image prune` without --all: so a tagged image (the current and
# previous runner and server image) and an image a container uses are never named, and nothing else is ever touched.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
t="$(mktemp -d)"; trap 'rm -rf "$t"' EXIT
mkdir "$t/bin" "$t/empty"
cat >"$t/bin/docker" <<'FAKE'
#!/usr/bin/env bash
echo "docker $*" >>"$FAKE_LOG"
[[ ${FAKE_DOCKER:-ok} == ok ]] || { echo "daemon down" >&2; exit 1; }
echo "Total reclaimed space: 4.2GB"
FAKE
chmod +x "$t/bin/docker"
export FAKE_LOG="$t/log"
fail() { echo "FAIL: $*"; exit 1; }
run() { : >"$FAKE_LOG"; env -u BOSSMAN_IMAGE_KEEP_HOURS PATH="$t/bin:/usr/bin:/bin" "$@" bash "$here/prune-images.sh"; }

out="$(run env)"
grep -qx 'docker image prune --force --filter until=72h' "$FAKE_LOG" || fail "default is 3 days: $(cat "$FAKE_LOG")"
[[ $(wc -l <"$FAKE_LOG") == 1 ]] || fail "exactly one docker call"
[[ $out == *"Total reclaimed space: 4.2GB"* ]] || fail "the total is shown: $out"
# Never --all / -a (that would remove the tagged :previous image), and never another resource.
! grep -Eq -- ' (-a|--all|rmi|rm|volume|container|system|network)( |$)' "$FAKE_LOG" || fail "touched more than untagged images: $(cat "$FAKE_LOG")"
run env BOSSMAN_IMAGE_KEEP_HOURS=24 >/dev/null
grep -qx 'docker image prune --force --filter until=24h' "$FAKE_LOG" || fail "set age used"
for v in 0 off; do
  run env BOSSMAN_IMAGE_KEEP_HOURS=$v >/dev/null
  [[ ! -s $FAKE_LOG ]] || fail "$v must not call docker"
done
run env BOSSMAN_IMAGE_KEEP_HOURS='3 days' >/dev/null 2>"$t/err" || fail "a bad value must not fail the caller"
[[ ! -s $FAKE_LOG ]] || fail "a bad value must not call docker"
grep -q 'whole number' "$t/err" || fail "a bad value is explained"
run env FAKE_DOCKER=fail >/dev/null 2>"$t/err" || fail "a docker failure must not fail the caller"
grep -q 'failed (ignored): daemon down' "$t/err" || fail "the failure is reported"
# No docker command at all (a PATH holding only the tools bash needs): skipped, exit 0.
env -u BOSSMAN_IMAGE_KEEP_HOURS PATH="$t/empty" "$(command -v bash)" "$here/prune-images.sh" | grep 'no docker command' >/dev/null || fail "no docker is skipped"
echo "prune-images: all ok"
