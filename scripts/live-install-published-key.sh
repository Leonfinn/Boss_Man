#!/usr/bin/env bash
# BOS-4139: prints one key for what the live website shows now: its publish stamp (published.txt, written by every
# scripts/publish-site.sh run) and the install commands on the guide pages. The workflow's hourly check runs the install
# test only when it has not tested this key, so a publish is noticed without any token. Exits 1, printing no key, when the
# site cannot be read (the daily run is what reports that).
#
#   LIVE_INSTALL_SITE_URL=https://example.com scripts/live-install-published-key.sh
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
site="${LIVE_INSTALL_SITE_URL:?}"
site="${site%/}"
pages="${LIVE_INSTALL_PAGES:-guides/install-on-linux}"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

get() { curl -sSL --retry 3 --retry-delay 5 --max-time 60 -o "$2" -w '%{http_code}' "$1"; }

files=()
n=0
for p in $pages; do
  n=$((n + 1))
  code="$(get "$site/$p" "$work/$n.html")"
  [ "$code" = 200 ] || { echo "live-install-published-key: $site/$p answered $code" >&2; exit 1; }
  files+=("$n.html")
done
# A site that was not published by publish-site.sh has no stamp; then only a change to the commands counts.
code="$(get "$site/published.txt" "$work/stamp")"
case "$code" in
  200) ;;
  404) : > "$work/stamp" ;;
  *) echo "live-install-published-key: $site/published.txt answered $code" >&2; exit 1 ;;
esac
# Run from the work folder: the output names each page's file, which must not change between runs.
(cd "$work" && node "$here/live-install-commands.mjs" "${files[@]}" > commands.json)
cat "$work/stamp" "$work/commands.json" | sha256sum | cut -c1-64
