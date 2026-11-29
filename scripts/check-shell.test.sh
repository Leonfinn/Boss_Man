#!/usr/bin/env bash
# BOS-2890: check-shell.sh checks the two host scripts (host-deployer.sh, host-report.sh) with SC2317 ("unreachable")
# excluded, because the deployer keeps the reporter's facts block as one copy nothing calls. Any other finding in them
# must still fail the check. This runs the real shellcheck on small fixture scripts, as the gate does. The earlier
# text filter printed a real finding and still exited 0 (the "real warning" cases below), so those are the ones that matter.
# The fixture lines are written in single quotes on purpose: they are script text, not to be expanded here.
# shellcheck disable=SC2016
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"
trap 'rm -rf "$T"' EXIT
fail() {
  echo "FAIL: $*"
  exit 1
}
command -v shellcheck >/dev/null 2>&1 || fail "shellcheck is not installed; this test needs the real tool"

mkdir -p "$T/repo/scripts"
cp "$here/check-shell.sh" "$T/repo/scripts/"
dep="$T/repo/scripts/host-deployer.sh"
rep="$T/repo/scripts/host-report.sh"

clean() { printf '%s\n' '#!/usr/bin/env bash' 'set -euo pipefail' 'echo hi' >"$1"; }
# SC2034: an unused local, a real warning.
unused_local() { printf '%s\n' '#!/usr/bin/env bash' 'set -euo pipefail' 'f() {' '  local a=$1 b=$2' '  echo "$a"' '}' 'f 1 2' >"$1"; }
# SC2115: rm -rf "$1"/* can expand to /*.
rm_root() { printf '%s\n' '#!/usr/bin/env bash' 'set -euo pipefail' 'x() { rm -rf "$1"/*; }' 'x "$@"' >"$1"; }
# Only SC2317: a function after exit, which ShellCheck calls unreachable.
unreachable() { printf '%s\n' '#!/usr/bin/env bash' 'set -euo pipefail' 'exit 0' 'g() { echo never; }' >"$1"; }
# A parse error.
broken() { printf '%s\n' '#!/usr/bin/env bash' 'if [ 1 -eq 1 ]; then' >"$1"; }

run() { # name expected-rc: runs check-shell on the two fixture host scripts and compares its exit code
  local got=0
  (cd "$T/repo" && scripts/check-shell.sh scripts/host-deployer.sh scripts/host-report.sh) >"$T/out" 2>&1 || got=$?
  if [ "$2" = 0 ]; then
    [ "$got" = 0 ] || fail "$1: check-shell exited $got, expected 0 (output: $(cat "$T/out"))"
  else
    [ "$got" != 0 ] || fail "$1: check-shell passed, expected a failure (output: $(cat "$T/out"))"
  fi
  echo "ok $1"
}

clean "$dep"; clean "$rep"
run "clean host scripts pass" 0

unreachable "$dep"; clean "$rep"
run "an SC2317-only host script passes" 0

unused_local "$dep"; clean "$rep"
run "a real warning in the deployer fails" 1

clean "$dep"; unused_local "$rep"
run "a real warning in the reporter fails" 1

unreachable "$dep"; rm_root "$rep"
run "an rm -rf finding beside SC2317 notes fails" 1

broken "$dep"; clean "$rep"
run "a syntax error fails" 1
