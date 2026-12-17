#!/usr/bin/env bash
# Pull the BuildKit image docker/setup-buildx-action runs, retrying a transient failure so one bad minute at the
# registry does not fail the whole run.
#   Pulls to the local image store the exact tag the workflow pins with `driver-opts: image=...`, so the builder's
#   `buildx inspect --bootstrap` finds it present and does not have to fetch it again over the network.
#
# On 2 Dec 2026 "Publish images" failed in docker/setup-buildx-action@v3 (BOS-3376): its single pull of
# moby/buildkit:buildx-stable-1 from Docker Hub got `TLS handshake timeout` from auth.docker.io, on a commit that
# changed nothing. The next run passed, so it is the same class of registry flake as the login one (BOS-3366,
# BOS-3367). This pre-pull retries it the way install-cosign.sh retries its download (BOS-1726); setup-buildx then
# boots from the cached image.
#
# PULL_BUILDKIT_IMAGE names any other image to pull the same way: ci.yml's "Install from the images" step pulls the
# throwaway registry (registry:2.8.3) through it (BOS-4213: one Docker Hub 500 failed main's CI on 11 Dec 2026).
#
# Pinned by tag, not digest: buildx-stable-1 is the moving tag setup-buildx uses by default, and pinning the same
# tag here keeps the two in step. A genuine "not found" (a wrong tag) still fails, because a retry cannot heal it.
#
# Up to 5 tries, 5 s apart, then a longer round: 30 then 60 s pauses, 6 tries each. PULL_BUILDKIT_PAUSE sets the
# long-pause length (default 30); PULL_BUILDKIT_GAP sets the gap between tries (default 5). Tests set both to 0 so
# even the give-up case runs at once. Idempotent; a second run is a no-op when the image is already present.
set -euo pipefail

image="${PULL_BUILDKIT_IMAGE:-moby/buildkit:buildx-stable-1}"

# does this attempt's error name a network drop rather than a refusal? <log file>
transient() {
  # "unexpected HTTP status: 5xx" is the registry itself failing (BOS-4213: Docker Hub answered a Head with 500 while CI
  # pulled registry:2.8.3). A 4xx is not matched: a wrong tag or no access cannot heal.
  # "unauthorized: incorrect username or password" is the one 4xx that is matched (BOS-4344): every caller pulls before any
  # `docker login` (publish.yml, release.yml, ci.yml), so no credential is in play and Docker Hub's token service
  # answering a bad-login error to an anonymous Head is its own fault. On 16 Dec 2026 it failed "Publish images" on
  # main's f02c7713 (run 49892345998) with that line, in 0 s, with no retry; the run before it failed the same minute.
  grep -qiE 'unauthorized: incorrect username or password|EOF|(TLS|tls: )?handshake (timeout|failure)|connection (reset|refused)|dial tcp|no such host|i/o timeout|temporary failure|network is unreachable|unexpected HTTP status: 5[0-9][0-9]|Get "https?://[^"]+": ' "$1"
}

errlog="$(mktemp)"
trap 'rm -f "$errlog"' EXIT

# try_burst <tries> <seconds between>: return 0 on the first success, 1 when a network drop outlasts the tries,
# 2 when the pull was refused and will not heal (wrong tag, unauthorized).
try_burst() {
  local tries="$1" delay="$2" i
  for ((i = 1; i <= tries; i++)); do
    if docker pull "$image" 2>"$errlog"; then
      return 0
    fi
    cat "$errlog" >&2
    if ! transient "$errlog"; then
      echo "pull-buildkit.sh: pulling ${image} was refused, not a network drop; not retrying" >&2
      return 2
    fi
    echo "pull-buildkit.sh: pulling ${image} failed (try $i/$tries); waiting ${delay}s" >&2
    sleep "$delay"
  done
  return 1
}

pause="${PULL_BUILDKIT_PAUSE:-30}"
gap="${PULL_BUILDKIT_GAP:-5}"
# Reset rc before each burst: on success try_burst leaves rc alone, so a failure from an earlier burst must not
# stick and mistake a later success for a failure.
rc=0
try_burst 5 "$gap" || rc=$?
[[ $rc == 0 ]] && { echo "pull-buildkit.sh: ${image} is ready"; exit 0; }
[[ $rc == 2 ]] && exit 1
sleep $((pause))
rc=0
try_burst 6 "$gap" || rc=$?
[[ $rc == 0 ]] && { echo "pull-buildkit.sh: ${image} is ready"; exit 0; }
[[ $rc == 2 ]] && exit 1
sleep $((pause * 2))
rc=0
try_burst 6 "$gap" || rc=$?
[[ $rc == 0 ]] && { echo "pull-buildkit.sh: ${image} is ready"; exit 0; }
echo "pull-buildkit.sh: could not pull ${image} after every retry" >&2
exit 1
