#!/usr/bin/env bash
# Install the pinned cosign (linux amd64) into a folder on PATH for the rest of a GitHub Actions job.
#   scripts/install-cosign.sh [version]     (default v2.4.1)
# Replaces sigstore/cosign-installer, whose single download failed once with curl exit 22 (an HTTP error from GitHub's
# release server) and failed the whole "Publish images" run on 17 Nov 2026 (BOS-1726). This one retries a transient
# download error (HTTP 408/429/5xx, a timeout, a dropped connection) and checks the file against a pinned SHA-256, so a
# bad or swapped file is refused, never run. A refusal (404 for a version that does not exist, 401/403) fails at once
# (BOS-4141): it used to be retried for minutes. Needs retry-external.sh beside it (the shared list of transient faults).
# Safe to run twice. To move to a new version, take the hash of cosign-linux-amd64 from that release's
# cosign_checksums.txt and add it below.
set -euo pipefail

version="${1:-v2.4.1}"
case "$version" in
  v2.4.1) want=8b24b946dd5809c6bd93de08033bcf6bc0ed7d336b7785787c080f574b89249b ;;
  *) echo "install-cosign.sh: no pinned SHA-256 for cosign $version; add it to this script" >&2; exit 2 ;;
esac

dest="${COSIGN_INSTALL_DIR:-${RUNNER_TEMP:-/tmp}/cosign-bin}"
mkdir -p "$dest"
url="https://github.com/sigstore/cosign/releases/download/$version/cosign-linux-amd64"

# curl's own --retry retries only what it counts as transient (a timeout, HTTP 408, 429, 500, 502, 503 or 504); no
# --retry-all-errors, so a 404 or 403 is not retried. Each round is up to 6 tries, 5 s apart. A bad minute outlasts one
# round (BOS-2299: Publish images run 863 failed after about 25 s), so a round that failed on a transient fault (the
# shared list in retry-external.sh) waits and tries again: up to 4 rounds, pausing 30, 60 and 90 s between them
# (COSIGN_ROUND_PAUSE scales the pause; tests set 0). Any other failure ends at once with curl's own error.
pause="${COSIGN_ROUND_PAUSE:-30}"
errlog="$(mktemp)"
trap 'rm -f "$errlog"' EXIT
round=1
until curl --fail --silent --show-error --location --retry 5 --retry-delay 5 \
  --connect-timeout 20 --max-time 120 --output "$dest/cosign.part" "$url" 2>"$errlog"; do
  cat "$errlog" >&2
  if ! "$(dirname "${BASH_SOURCE[0]}")/retry-external.sh" --is-transient "$errlog"; then
    rm -f "$dest/cosign.part"
    echo "install-cosign.sh: the download was refused, not a transient fault; not retrying" >&2
    exit 1
  fi
  if (( round >= 4 )); then echo "install-cosign.sh: download failed after $round rounds" >&2; exit 1; fi
  echo "install-cosign.sh: download round $round failed; waiting $((pause * round)) s" >&2
  sleep $((pause * round))
  round=$((round + 1))
done
got="$(sha256sum "$dest/cosign.part" | cut -d' ' -f1)"
if [[ $got != "$want" ]]; then
  rm -f "$dest/cosign.part"
  echo "install-cosign.sh: SHA-256 of the download is $got, wanted $want" >&2
  exit 1
fi
chmod +x "$dest/cosign.part"
mv -f "$dest/cosign.part" "$dest/cosign"

if [[ -n ${GITHUB_PATH:-} ]]; then echo "$dest" >> "$GITHUB_PATH"; fi
"$dest/cosign" version
