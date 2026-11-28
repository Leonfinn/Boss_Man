#!/usr/bin/env bash
# The runner image must run shell tests under the same awk as GitHub's ubuntu runners (BOS-2922): gawk, not Debian's default
# mawk. A test that passed under mawk on the runner failed on GitHub because gawk warns on a backslash escape passed with -v.
# This reads the Dockerfile only (the check has no Docker socket); the image's own smoke RUN proves it in a real build.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
df=apps/runner/Dockerfile
[ -f "$df" ] || { echo "FAIL: $df is missing"; exit 1; }

# The apt line that installs the workspace tools must pull in gawk.
apt_line="$(grep -n 'apt-get install -y --no-install-recommends git openssh-client' "$df" || true)"
[ -n "$apt_line" ] || { echo "FAIL: $df: the workspace apt-get install line is gone (test is broken)"; exit 1; }
grep -qE 'shellcheck[\t ]+gawk([\t ]|$)' <<<"$apt_line" || {
  echo "FAIL: $df: the workspace apt-get line must install gawk, so awk matches GitHub (gawk, not mawk)"; exit 1; }

# Installing gawk keeps its own /usr/bin/awk symlink; the alternative must point awk at gawk, or mawk may win.
grep -q 'update-alternatives --set awk /usr/bin/gawk' "$df" || {
  echo "FAIL: $df: must run 'update-alternatives --set awk /usr/bin/gawk' so awk resolves to gawk"; exit 1; }

# The build must prove it in the built image, not only in this file.
# shellcheck disable=SC2016  # the $(...) is literal text matched against the Dockerfile line
grep -q 'readlink -f "$(command -v awk)"' "$df" || {
  echo "FAIL: $df: needs a smoke RUN that fails the build when awk is not gawk"; exit 1; }

echo "runner-awk: the runner image installs gawk as awk and smoke-checks it"
