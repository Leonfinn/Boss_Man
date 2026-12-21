#!/usr/bin/env bash
# Run an image build-and-push command (the `docker buildx build ... push=true` of "Publish images"), or a plain
# `docker build` that pulls base images, retrying it when the registry fails on its side, so one bad minute at the
# registry does not fail the whole run.
#   Usage: scripts/push-image.sh <command> [args...]
#
# On 3 Dec 2026 "Publish images" failed in "build boss-man-netguard (arm64)" (BOS-3478): the push got
# `denied: permission_denied: unable to connect to authzd server: twirp error internal ... circuit breaker rejected the
# call` from ghcr.io, while four other images pushed to the same registry in the same minute. That is GitHub's own
# permission service tripping, the same class of registry flake as the login (BOS-3366) and BuildKit pull (BOS-3376)
# ones, on a commit that changed nothing. A retry rebuilds from the builder's cache, so it costs seconds.
#
# Retried: a push error that names the registry's own fault (authzd, a circuit breaker, a twirp internal error, an HTTP
# 429 or 5xx) or a network drop or timeout. Not retried, failing at once with the command's own error: anything else, such as a Dockerfile
# that does not build or a real `denied` (a token without packages: write), because a retry cannot heal those.
#
# Up to 4 tries; the pauses between them are PUSH_IMAGE_PAUSE (default 30) seconds, then twice and four times that
# (30, 60, 120 s: about 3.5 minutes of waiting, inside the job's 20-minute limit). Tests set PUSH_IMAGE_PAUSE=0.
set -euo pipefail

(($# > 0)) || { echo "usage: scripts/push-image.sh <command> [args...]" >&2; exit 2; }

# does this attempt's output name a registry-side fault or a network drop rather than a refusal or a build error? <log>
# BOS-4448: only the tail of the log is classified, so a real Dockerfile failure whose build output mentions "timed out"
# or a heredoc mark "<<EOF" is not retried. A build step that exited nonzero is never a registry fault, even when its
# command line or output names a timeout or EOF. The one shared list (BOS-4141: it adds 429 and timeouts this script used
# to miss); retry-external.sh sits beside this script, also when publish.yml copies the helpers from the workflow's own
# commit.
transient() {
  tail -n 30 "$1" >"$tail_log"
  if grep -qiE 'did not complete successfully|dockerfile parse error|failed to read dockerfile' "$tail_log"; then
    return 1
  fi
  "$(dirname "${BASH_SOURCE[0]}")/retry-external.sh" --is-transient "$tail_log"
}

log="$(mktemp)"; tail_log="$(mktemp)"
trap 'rm -f "$log" "$tail_log"' EXIT

pause="${PUSH_IMAGE_PAUSE:-30}"
tries=4
for ((i = 1; i <= tries; i++)); do
  # Output still streams to the job log; a copy is kept to tell a registry fault from a real failure.
  if "$@" 2>&1 | tee "$log"; then
    exit 0
  fi
  if ! transient "$log"; then
    echo "push-image.sh: the build or push failed, and not on a registry fault; not retrying" >&2
    exit 1
  fi
  if ((i < tries)); then
    wait_s=$((pause * (1 << (i - 1))))
    echo "push-image.sh: the registry failed on its side (try $i/$tries); retrying in ${wait_s}s" >&2
    sleep "$wait_s"
  fi
done
echo "push-image.sh: the registry still failed after $tries tries" >&2
exit 1
