#!/usr/bin/env bash
# Run `cosign sign` or `cosign sign-blob`, retrying on a transient Sigstore (Rekor, Fulcio, OIDC) or registry fault so
# one bad minute at Sigstore does not fail the whole image publish.
#   Usage: scripts/cosign-sign.sh <sign|sign-blob> [args...]
#
# On 11 Dec 2026 "Publish images" failed in "publish boss-man-runner" / "Sign it in every registry" (BOS-4128):
# `cosign sign --yes` got `Post "https://rekor.sigstore.dev/api/v1/log/entries": POST https://rekor.sigstore.dev/api/v1/log/entries
# giving up after 4 attempt(s)` on a commit that changed neither the workflow nor any publish script. Cosign's built-in
# HTTP client only retries Rekor 4 times over a few seconds, so a short Sigstore blip fails the job.
#
# Retried: a transient Sigstore/Rekor/Fulcio error (giving up after N attempts, HTTP 429/5xx), a registry-side fault
# (authzd, circuit breaker, twirp internal error) or a network drop. Not retried, failing at once with cosign's own
# error: anything else, such as a real permission refusal (missing id-token or packages: write), a missing image digest,
# or bad arguments, because a retry cannot heal those.
#
# Up to 4 tries; pauses are COSIGN_SIGN_PAUSE (default 20) seconds, then twice and four times that (20, 40, 80 s: about
# 2.3 minutes of waiting, inside the merge job's 10-minute limit even with two registries). Tests set COSIGN_SIGN_PAUSE=0.
set -euo pipefail

case "${1:-}" in
  sign | sign-blob) ;;
  *) echo "usage: scripts/cosign-sign.sh <sign|sign-blob> [args...]" >&2; exit 2 ;;
esac

# does this attempt's output name a transient Sigstore, registry or network fault rather than a refusal or usage error? <log>
# The one shared list (BOS-4141), so this helper and the others cannot drift apart; it sits beside this script, also when
# publish.yml copies the helpers from the workflow's own commit.
transient() {
  "$(dirname "${BASH_SOURCE[0]}")/retry-external.sh" --is-transient "$1"
}

log="$(mktemp)"
trap 'rm -f "$log"' EXIT

pause="${COSIGN_SIGN_PAUSE:-20}"
tries=4
for ((i = 1; i <= tries; i++)); do
  # Output still streams to the job log; a copy is kept to tell a transient fault from a real refusal.
  if cosign "$@" 2>&1 | tee "$log"; then
    exit 0
  fi
  if ! transient "$log"; then
    echo "cosign-sign.sh: signing failed, and not on a transient Sigstore or registry error; not retrying" >&2
    exit 1
  fi
  if ((i < tries)); then
    wait_s=$((pause * (1 << (i - 1))))
    echo "cosign-sign.sh: signing failed on a transient Sigstore or registry error (try $i/$tries); retrying in ${wait_s}s" >&2
    sleep "$wait_s"
  fi
done
echo "cosign-sign.sh: signing still failed after $tries tries" >&2
exit 1
