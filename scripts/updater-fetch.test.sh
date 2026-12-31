#!/usr/bin/env bash
# BOS-4805: does the Update button's first step work in the container an images install really runs? Starts only the updater, exactly
# as an install file sets it up (its networks, read-only disk, temporary folder, user and memory), and has that image's own code
# download a published release from GitHub and check its signature. Every button update failed here on 0.1.0-beta.5 to beta.7:
# beta.5 and beta.6 had no way out to the internet, beta.7 had nowhere to write a temporary file. The older live test
# (scripts/updater-live.sh) could not see either, because it calls the later steps directly with a made-up release.
#
# Needs Docker and the internet, so without UPDATER_FETCH_IMAGE it only says it was skipped. CI's `images` job sets it.
#   UPDATER_FETCH_IMAGE=boss-man-updater:ci scripts/updater-fetch.test.sh
#   UPDATER_FETCH_VERSION   the published release to check (default 0.1.0-beta.7, which stays published)
#   UPDATER_FETCH_REPO, UPDATER_FETCH_REGISTRY   where that release is and the registry it lists (a fork sets its own)
#   UPDATER_FETCH_SUBNET    three numbers of a free private network, when 172.30.1 is taken on this machine
# Uses its own compose projects (bmfetch<number>-...), never publishes a port, and removes what it made. Safe beside a real install.
set -uo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.." || exit 1

image="${UPDATER_FETCH_IMAGE:-}"
[ -n "$image" ] || { echo "skip: UPDATER_FETCH_IMAGE is not set (this test needs Docker, the internet and a built updater image)"; exit 0; }
for t in docker jq; do command -v "$t" >/dev/null || { echo "FAIL $t is missing"; exit 1; }; done
docker info --format 'Docker {{.ServerVersion}} on {{.Architecture}}' || { echo "FAIL Docker does not answer"; exit 1; }

version="${UPDATER_FETCH_VERSION:-0.1.0-beta.7}"
net="${UPDATER_FETCH_SUBNET:-172.30.1}"
fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fail=1; }
T="$(mktemp -d)"
P="" file=""
dc() { docker compose -p "$P" --env-file "$T/images.env" -f "$file" -f "$T/image.yml" "$@"; }
remove() {
  [ -n "$P" ] || return 0
  dc down -v --remove-orphans >"$T/down.log" 2>&1 || { cat "$T/down.log"; bad "could not remove the test's own project $P"; }
  P=""
}
trap 'remove; rm -rf "$T"' EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
unset COMPOSE_FILE COMPOSE_PROFILES COMPOSE_PROJECT_NAME

# The digests are never used: the override below puts the image under test in place of the published one.
D="sha256:$(printf '0%.0s' {1..64})"
cat >"$T/images.env" <<EOF
BOSSMAN_VERSION=0.0.0-fetch
BOSSMAN_REGISTRY=${UPDATER_FETCH_REGISTRY:-ghcr.io/leonfinn}
BOSSMAN_UPDATER_REPO=${UPDATER_FETCH_REPO:-Leonfinn/Boss_Man}
BOSSMAN_SERVER_DIGEST=$D
BOSSMAN_LAUNCHER_DIGEST=$D
BOSSMAN_NETGUARD_DIGEST=$D
BOSSMAN_RUNNER_DIGEST=$D
BOSSMAN_UPDATER_DIGEST=$D
BOSSMAN_FRONT_SUBNET=$net.48/28
BOSSMAN_FRONT_RANGE=$net.56/29
BOSSMAN_FRONT_PROXY_IP=$net.50
EOF
[ -z "${BOSSMAN_DOCKER_SOCK:-}" ] || echo "BOSSMAN_DOCKER_SOCK=$BOSSMAN_DOCKER_SOCK" >>"$T/images.env"
cat >"$T/image.yml" <<EOF
services:
  updater:
    image: $image
    pull_policy: never
EOF

# check <short name> <install file> <wanted result> <what it proves> [PROBE_REPAIR]
# Up to three tries: a real download can fail for a reason that is not ours, and each miss is printed with its cause.
check() {
  local name="$1" want="$3" what="$4" repair="${5:-0}" try out got=""
  P="bmfetch$$-$name" file="$2"
  for try in 1 2 3; do
    out="$(dc run --rm --no-deps -T --name "$P-probe" -e PROBE_VERSION="$version" -e PROBE_REPAIR="$repair" \
      updater node --input-type=module - <scripts/updater-probe.mjs 2>"$T/err.log")" || out="${out:-{\"result\":\"did not run\"\}}"
    out="$(tail -n 1 <<<"$out")"
    got="$(jq -r '.result // "no answer"' <<<"$out" 2>"$T/jq.err" || cat "$T/jq.err")"
    [ "$got" != "$want" ] || break
    echo "     $name, try $try: wanted '$want', got: $out"
    grep -v 'Creating\|Created' "$T/err.log" | tail -n 8 | cut -c1-300 | sed 's/^/     | /'
  done
  if [ "$got" = "$want" ]; then ok "$what: $out"; else bad "$what: wanted '$want', got '$got'"; fi
  last="$out"
  remove
}

last=""
check beta6 scripts/fixtures/images-updater-beta6.yml no_route "the beta.6 install file cannot reach GitHub"
check beta7 scripts/fixtures/images-updater-beta7.yml no_temp_space "the beta.7 install file cannot write a temporary file"
check this docker-compose.images.yml verified "this branch's install file downloads release $version and checks its signature"
# Criterion 3 of the ticket: the disk stays read-only and the one new writable place has a limit.
if jq -e '.uid == 1000 and .rootReadOnly == true and .tmpSizeKb == 16384' <<<"$last" >/dev/null; then
  ok "it does so as user 1000 on a read-only disk, with 16 MB for temporary files"
else bad "wanted user 1000, a read-only disk and a 16384 kB temporary folder: $last"; fi
# An updater made by an older version has no temporary folder of its own; it finds one in its state volume when it starts.
check repair scripts/fixtures/images-updater-beta7.yml verified "on the beta.7 install file, the updater's own start-up repair is enough" 1

[ "$fail" -eq 0 ] && echo "updater-fetch: everything passed" || echo "updater-fetch: FAILED (see the FAIL lines above)"
exit "$fail"
