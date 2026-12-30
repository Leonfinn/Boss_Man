#!/usr/bin/env bash
# Guard (BOS-4836): no tracked shell test (*.test.sh) with pipefail pipes into grep -q, grep -m or head.
# Runs in test-shell.sh and automatically in check-quick.sh (shell-tests-for-changes.sh picks up git ls-files guards).
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
root="$(cd "$here/.." && pwd)"
mapfile -t files < <(git -C "$root" ls-files -- '*.test.sh')
[ "${#files[@]}" -gt 10 ] || { echo "FAIL: found only ${#files[@]} shell tests under $root" >&2; exit 1; }
node "$here/check-pipefail-pipe.mjs" --root "$root" "${files[@]}"
